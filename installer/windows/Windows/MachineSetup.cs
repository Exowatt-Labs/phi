using System;
using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
namespace Exowatt.Phi.Setup
{
    public static class MachineSetup
    {
        public static string InstallRoot => Path.Combine(Environment.GetFolderPath(
            Environment.SpecialFolder.ProgramFiles), "Exowatt", "Phi");
        public static void CheckTarget(string folder, bool uninstall)
        {
            var target = Path.GetFullPath(folder).TrimEnd('\\');
            if (!string.Equals(target, InstallRoot, StringComparison.OrdinalIgnoreCase))
                throw new SetupException("The installer target is outside Phi's managed program folder.");
            UserProfile.RequireOwnedDirectory(target);
            if (!Directory.Exists(target)) return;
            var owner = Path.Combine(target, "owner.id");
            if (!File.Exists(owner) || File.ReadAllText(owner).Trim() != InstallIntegrity.Product)
                throw new SetupException("The existing folder is not owned by Phi setup. It was retained.");
            if (uninstall)
                foreach (var path in Directory.EnumerateFileSystemEntries(target, "*", SearchOption.AllDirectories))
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                        throw new SetupException("The installed tree contains a linked path. Inspect it before uninstalling.");
        }
        public static void InstallDispatchers(string appFolder)
        {
            CheckTarget(InstallRoot, false);
            foreach (var name in new[] { "phi.exe", "PhiSetup.exe" })
            {
                var source = Path.Combine(appFolder, "dispatch", name);
                var target = Path.Combine(InstallRoot, name);
                if (File.Exists(target) && Hash(target) == Hash(source)) continue;
                var backup = target + ".previous-" + Guid.NewGuid().ToString("N");
                if (File.Exists(target)) File.Move(target, backup);
                try { File.Copy(source, target, false); }
                catch { if (File.Exists(backup) && !File.Exists(target)) File.Move(backup, target); throw; }
            }
        }
        private static string Hash(string path)
        {
            using (var stream = File.OpenRead(path))
            using (var hash = System.Security.Cryptography.SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(stream));
        }
        public static void RegisterPath()
        {
            CheckTarget(InstallRoot, false);
            using (var env = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
                @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment", true))
            using (var product = Microsoft.Win32.Registry.LocalMachine.CreateSubKey(@"SOFTWARE\Exowatt\Phi"))
            {
                var raw = env.GetValue("Path", "", Microsoft.Win32.RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
                if (raw == null) throw new SetupException("The system PATH format is unsupported. It was retained.");
                var kind = env.GetValueKind("Path");
                foreach (var segment in raw.Split(';'))
                    if (SamePath(segment, InstallRoot)) return;
                var oldOwned = product.GetValue("PathOwned");
                try
                {
                    env.SetValue("Path", raw + ";" + InstallRoot, kind);
                    product.SetValue("PathOwned", 1, Microsoft.Win32.RegistryValueKind.DWord);
                }
                catch
                {
                    env.SetValue("Path", raw, kind);
                    if (oldOwned == null) product.DeleteValue("PathOwned", false);
                    else product.SetValue("PathOwned", oldOwned);
                    throw;
                }
            }
            BroadcastEnvironment();
        }
        public static void RemovePath()
        {
            using (var product = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Exowatt\Phi"))
            {
                if ((string)product?.GetValue("Product") != InstallIntegrity.Product)
                    throw new SetupException("No matching machine ownership record.");
                if (!Equals(product.GetValue("PathOwned"), 1)) return;
            }
            using (var env = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
                @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment", true))
            {
                var raw = env.GetValue("Path", "", Microsoft.Win32.RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
                if (raw == null) throw new SetupException("The system PATH was retained; inspect it manually.");
                var kept = new System.Collections.Generic.List<string>();
                foreach (var segment in raw.Split(';')) if (!SamePath(segment, InstallRoot)) kept.Add(segment);
                env.SetValue("Path", string.Join(";", kept), env.GetValueKind("Path"));
            }
            BroadcastEnvironment();
        }
        private static bool SamePath(string value, string expected)
        {
            try { return string.Equals(Path.GetFullPath(Environment.ExpandEnvironmentVariables(
                value.Trim().Trim('"'))).TrimEnd('\\'), expected, StringComparison.OrdinalIgnoreCase); }
            catch { return false; }
        }
        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        private static extern IntPtr SendMessageTimeout(IntPtr target, uint message,
            UIntPtr word, string value, uint flags, uint timeout, out UIntPtr result);
        private static void BroadcastEnvironment()
        {
            UIntPtr result;
            SendMessageTimeout(new IntPtr(0xffff), 0x001A, UIntPtr.Zero, "Environment", 2, 5000, out result);
        }
        public static string FindBash()
        {
            var candidates = new System.Collections.Generic.List<string>
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Git", "bin", "bash.exe")
            };
            using (var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SOFTWARE\GitForWindows"))
            {
                var folder = key?.GetValue("InstallPath") as string;
                if (!string.IsNullOrWhiteSpace(folder) && Path.IsPathRooted(folder))
                    candidates.Add(Path.Combine(folder, "bin", "bash.exe"));
            }
            foreach (var candidate in candidates) if (File.Exists(candidate)) return candidate;
            return null;
        }
        public static async Task<int> EnsurePrerequisitesAsync(string appFolder)
        {
            if (!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(
                WindowsBuiltInRole.Administrator)) return 740;
            if (FindBash() != null) return 0;
            var payload = Path.Combine(appFolder, "payload");
            var document = JObject.Parse(File.ReadAllText(Path.Combine(payload, "payload.json")));
            var file = (string)document["git"]?["file"];
            var hash = (string)document["git"]?["sha256"];
            var signer = (string)document["git"]?["signerThumbprint"];
            if (!Regex.IsMatch(signer ?? "", "^[A-F0-9]{40}$")) return 1603;
            PayloadManifest.VerifyPinnedFile(payload, file, hash);
            var installer = Path.Combine(payload, file);
            var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
                @"WindowsPowerShell\v1.0\powershell.exe");
            const string check = "$s=Get-AuthenticodeSignature -LiteralPath $env:PHI_GIT_INSTALLER; "
                + "if($s.Status -eq 'Valid' -and $s.SignerCertificate.Thumbprint -eq "
                + "$env:PHI_GIT_SIGNER){exit 0}else{exit 1}";
            var signature = await ProcessRunner.RunAsync(powershell,
                new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", check }, null,
                new System.Collections.Generic.Dictionary<string, string>
                    { ["PHI_GIT_INSTALLER"] = installer, ["PHI_GIT_SIGNER"] = signer },
                90, CancellationToken.None).ConfigureAwait(false);
            if (signature.ExitCode != 0) return 1603;
            var installed = await ProcessRunner.RunAsync(installer, new[] {
                "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-", "/NOCANCEL",
                "/RESTARTEXITCODE=3010" }, null, null, 900, CancellationToken.None).ConfigureAwait(false);
            if (installed.ExitCode != 0 && installed.ExitCode != 3010) return 1603;
            if (FindBash() == null) return 1603;
            return installed.ExitCode;
        }
    }
}
