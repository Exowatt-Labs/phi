using System;
using System.IO;
using System.Security.Principal;
using System.Windows.Forms;
using System.Threading;
using System.Diagnostics;
namespace Exowatt.Phi.Setup
{
    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                if (args.Length == 2 && args[0] == "--matches-package")
                {
                    InstallIntegrity.VerifyPackage(args[1], AppDomain.CurrentDomain.BaseDirectory); return 0;
                }
                if (args.Length == 2 && (args[0] == "--validate-payload" || args[0] == "--detect-installed"))
                {
                    InstallIntegrity.Verify(args[1]);
                    PayloadManifest.Load(Path.Combine(Path.GetFullPath(args[1]), "payload"), verifyFiles: false);
                    return args[0] == "--detect-installed" && MachineSetup.FindBash() == null ? 1 : 0;
                }
                if (args.Length == 2 && (args[0] == "--check-target" || args[0] == "--check-uninstall-target"))
                {
                    MachineSetup.CheckTarget(args[1], args[0] == "--check-uninstall-target"); return 0;
                }
                if (args.Length == 1 && args[0] == "--install-dispatchers")
                { MachineSetup.InstallDispatchers(AppDomain.CurrentDomain.BaseDirectory); return 0; }
                if (args.Length == 1 && args[0] == "--register-path")
                { MachineSetup.RegisterPath(); return 0; }
                if (args.Length == 1 && args[0] == "--remove-path")
                { MachineSetup.RemovePath(); return 0; }
                if (args.Length == 1 && args[0] == "--ensure-prerequisites")
                    return MachineSetup.EnsurePrerequisitesAsync(AppDomain.CurrentDomain.BaseDirectory)
                        .GetAwaiter().GetResult();
                var launch = args.Length == 1 && args[0] == "--launch";
                if (args.Length != 0 && !launch && !(args.Length == 1 && args[0] == "--configure")) return 2;
                if (WindowsIdentity.GetCurrent().IsSystem) return 740;
                try { InteractiveUser.RequireOwner(); }
                catch (SetupException ex)
                {
                    MessageBox.Show(ex.Message, "Phi Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    return 740;
                }
                if (launch)
                {
                    try
                    {
                        if (UserProfile.Load() != null && SecretStore.Get() != null)
                        {
                            Process.Start(new ProcessStartInfo(Path.Combine(
                                AppDomain.CurrentDomain.BaseDirectory, "phi.exe")) { UseShellExecute = true });
                            return 0;
                        }
                    }
                    catch (SetupException) { }
                }
                using (var mutex = new Mutex(false, "Global"+(char)92+"Exowatt.Phi.Setup."+UserProfile.UserSid))
                {
                    var owned = false;
                    try { owned = mutex.WaitOne(0); } catch (AbandonedMutexException) { owned = true; }
                    if (!owned)
                    {
                        MessageBox.Show("Phi Setup is already open for your account.", "Phi Setup");
                        return 0;
                    }
                    try
                    {
                Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new SetupForm()); return 0;
                    }
                    finally { mutex.ReleaseMutex(); }
                }
            }
            catch { return 1603; }
        }
    }
}
