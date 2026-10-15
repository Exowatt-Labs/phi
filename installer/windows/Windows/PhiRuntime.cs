using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;
namespace Exowatt.Phi.Setup
{
    public sealed class PhiRuntime
    {
        public readonly string AppFolder;
        public readonly PayloadManifest Manifest;
        public string Binary => Path.Combine(AppFolder, "runtime", "phi.exe");
        public PhiRuntime(string folder, bool verifyPayload = true)
        {
            AppFolder = Path.GetFullPath(folder);
            if (verifyPayload) InstallIntegrity.Verify(AppFolder);
            Manifest = PayloadManifest.Load(Path.Combine(AppFolder, "payload"), verifyFiles: false);
            if (!File.Exists(Binary) || (File.GetAttributes(Binary) & FileAttributes.ReparsePoint) != 0)
                throw new SetupException("The installed Phi runtime is missing or linked. Repair Phi.");
        }
        public async Task PrepareAsync(IProgress<string> progress, CancellationToken cancel)
        {
            UserProfile.PrepareFolder();
            if (MachineSetup.FindBash() == null)
                throw new SetupException("Git for Windows is required. Run the approved Phi installer to prepare it.");
            UserProfile.RequireOwnedDirectory(UserProfile.AgentFolder);
            Directory.CreateDirectory(UserProfile.AgentFolder);
            progress?.Report("Checking the installed Windows Phi runtime…");
            var result = await ProcessRunner.RunAsync(Binary, new[] { "--version" }, null,
                ProfileEnvironment(null, UserProfile.AgentFolder, Path.Combine(AppFolder, "tools")), 30, cancel).ConfigureAwait(false);
            if (result.ExitCode != 0 || result.Output.Trim() != Manifest.Version)
                throw new SetupException("The installed Phi version differs from its package. Repair Phi.");
        }
        private static void CheckFile(string path)
        {
            UserProfile.RequireOwnedDirectory(Path.GetDirectoryName(path));
            if (File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new SetupException("A managed Phi configuration file is linked. Inspect it before retrying.");
        }
        private static void SaveJson(string path, JObject value, List<FileChange> changes = null)
        {
            CheckFile(path);
            var temp = Path.Combine(Path.GetDirectoryName(path), ".setup-" + Guid.NewGuid().ToString("N"));
            var original = changes != null && File.Exists(path) ? File.ReadAllBytes(path) : null;
            var bytes = new UTF8Encoding(false).GetBytes(value.ToString());
            try
            {
                File.WriteAllBytes(temp, bytes);
                if (File.Exists(path)) File.Replace(temp, path, null); else File.Move(temp, path);
                changes?.Add(new FileChange { Path = path, Original = original, Written = bytes });
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }
        private static void Configure(string folder, string model, List<FileChange> changes = null)
        {
            UserProfile.RequireOwnedDirectory(folder); Directory.CreateDirectory(folder);
            var modelsPath = Path.Combine(folder, "models.json");
            CheckFile(modelsPath);
            if (File.Exists(modelsPath) && new FileInfo(modelsPath).Length > 1024 * 1024)
                throw new SetupException("Managed model configuration is too large. Inspect it before retrying.");
            var catalog = File.Exists(modelsPath) ? JObject.Parse(File.ReadAllText(modelsPath)) : new JObject();
            var providers = catalog["providers"] as JObject;
            if (providers == null) catalog["providers"] = providers = new JObject();
            providers["exowatt"] = ManagedCatalog.Create(model)["providers"]["exowatt"].DeepClone();
            SaveJson(modelsPath, catalog, changes);
            var settingsPath = Path.Combine(folder, "settings.json");
            CheckFile(settingsPath);
            if (File.Exists(settingsPath) && new FileInfo(settingsPath).Length > 1024 * 1024)
                throw new SetupException("Managed settings are too large. Inspect them before retrying.");
            var settings = File.Exists(settingsPath) ? JObject.Parse(File.ReadAllText(settingsPath)) : new JObject();
            settings["defaultProvider"] = "exowatt"; settings["defaultModel"] = model;
            settings["shellPath"] = MachineSetup.FindBash();
            SaveJson(settingsPath, settings, changes);
            var authPath = Path.Combine(folder, "auth.json"); CheckFile(authPath);
            // Never read an existing credential store. Validate it through Phi's public command.
            if (!File.Exists(authPath))
            {
                var reference = new UTF8Encoding(false).GetBytes(new JObject { ["exowatt"] = new JObject
                    { ["type"] = "api_key", ["key"] = "$EXOWATT_API_KEY" } }.ToString());
                using (var created = new FileStream(authPath, FileMode.CreateNew, FileAccess.Write, FileShare.Read))
                    created.Write(reference, 0, reference.Length);
            }
        }
        public async Task VerifyAsync(string key, string model, IProgress<string> progress,
            CancellationToken cancel)
        {
            GatewayClient.ValidateKey(key);
            progress?.Report("Checking Phi with a disposable file. No project files are sent…");
            var probe = Path.Combine(UserProfile.Folder, "verify-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(probe);
            try
            {
                var agent = Path.Combine(probe, "agent"); Configure(agent, model);
                SaveJson(Path.Combine(agent, "settings.json"), new JObject {
                    ["defaultProvider"] = "exowatt", ["defaultModel"] = model,
                    ["shellPath"] = MachineSetup.FindBash(),
                    ["errorFallback"] = new JObject { ["enabled"] = false },
                    ["refusalFallback"] = new JObject { ["chain"] = new JArray() } });
                var token = await ProcessRunner.RunAsync(Binary, new[] { "auth", "token" }, null,
                    ProfileEnvironment(key, agent, Path.Combine(AppFolder, "tools")), 30, cancel).ConfigureAwait(false);
                var matched = token.ExitCode == 0 && SameKey(key, token.Output.TrimEnd('\r', '\n'));
                token.Output = null;
                if (!matched) throw new SetupException("Phi could not resolve the temporary connection. Retry setup.");
                var file = Path.Combine(probe, "read-check.txt");
                var marker = "PHI_SETUP_" + Guid.NewGuid().ToString("N");
                File.WriteAllText(file, marker, new UTF8Encoding(false));
                var prompt = "Use the read tool to read the text file at "
                    + Newtonsoft.Json.JsonConvert.SerializeObject(file)
                    + ". Reply with exactly its contents and no other text.";
                var result = await ProcessRunner.RunAsync(Binary, new[] {
                    "--mode", "json", "--no-extensions", "--no-skills", "--no-prompt-templates",
                    "--tools", "read", "--no-session", "--provider", "exowatt", "--model", model,
                    "--print", prompt }, null, ProfileEnvironment(key, agent, Path.Combine(AppFolder, "tools")), 100, cancel).ConfigureAwait(false);
                if (result.ExitCode != 0 || !result.Output.Contains(marker))
                    throw new SetupException("Phi did not finish its file-read check. Choose another coding model or retry.");
            }
            finally
            {
                UserProfile.RequireOwnedDirectory(probe);
                if (Directory.Exists(probe)) Directory.Delete(probe, true);
            }
        }
        private sealed class FileChange
        {
            public string Path;
            public byte[] Original, Written;
        }
        public async Task SaveConnectionAsync(string key, string model, CancellationToken cancel)
        {
            GatewayClient.ValidateKey(key); UserProfile.PrepareFolder();
            var auth = Path.Combine(UserProfile.AgentFolder, "auth.json"); CheckFile(auth);
            if (File.Exists(auth))
            {
                var token = await ProcessRunner.RunAsync(Binary, new[] { "auth", "token" }, null,
                    ProfileEnvironment(key, UserProfile.AgentFolder, Path.Combine(AppFolder, "tools")),
                    30, cancel).ConfigureAwait(false);
                var matched = token.ExitCode == 0 && SameKey(key, token.Output.TrimEnd('\r', '\n'));
                token.Output = null;
                if (!matched) throw new SetupException("The existing managed credential configuration differs. It was retained. Contact IT.");
            }
            var old = SecretStore.Get(); var stored = false; var changes = new List<FileChange>();
            try
            {
                Configure(UserProfile.AgentFolder, model, changes);
                SecretStore.Save(key); stored = true;
                new UserProfile { ReleaseId = Manifest.ReleaseId, Model = model }.Save();
            }
            catch
            {
                if (stored) { if (old != null) SecretStore.Save(old); else SecretStore.Forget(); }
                foreach (var change in changes.AsEnumerable().Reverse())
                {
                    CheckFile(change.Path);
                    // Preserve a concurrent edit instead of overwriting it during recovery.
                    if (!File.Exists(change.Path) || !File.ReadAllBytes(change.Path).SequenceEqual(change.Written)) continue;
                    if (change.Original == null) File.Delete(change.Path);
                    else File.WriteAllBytes(change.Path, change.Original);
                }
                throw;
            }
        }
        private static bool SameKey(string left, string right)
        {
            if (left.Length != right.Length) return false;
            var different = 0; for (var i = 0; i < left.Length; i++) different |= left[i] ^ right[i];
            return different == 0;
        }
        public static Dictionary<string, string> ProfileEnvironment(string key, string folder, string toolsFolder = null)
        {
            var env = new Dictionary<string, string> { ["PHI_CODING_AGENT_DIR"] = folder };
            if (toolsFolder != null)
                env["PATH"] = toolsFolder + ";" + (Environment.GetEnvironmentVariable("PATH") ?? "");
            if (key != null) { GatewayClient.ValidateKey(key); env["EXOWATT_API_KEY"] = key; }
            return env;
        }
    }
}
