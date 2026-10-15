using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Threading;
namespace Exowatt.Phi.Setup
{
    internal static class Program
    {
        private static int Main(string[] args)
        {
            try
            {
                if (args.Length == 1 && args[0] == "--windows-setup")
                {
                    Process.Start(new ProcessStartInfo(Path.Combine(
                        AppDomain.CurrentDomain.BaseDirectory, "PhiSetup.exe")) { UseShellExecute = true });
                    return 0;
                }
                var profile = UserProfile.Load(); var key = SecretStore.Get();
                if (profile == null || string.IsNullOrEmpty(key))
                {
                    Console.Error.WriteLine("Phi is installed. Open Phi Setup from Start to connect your own key.");
                    return 20;
                }
                var runtime = new PhiRuntime(AppDomain.CurrentDomain.BaseDirectory, verifyPayload: false);
                if (profile.ReleaseId != runtime.Manifest.ReleaseId)
                {
                    Console.Error.WriteLine("Refreshing the installed Phi workspace…");
                    runtime.PrepareAsync(null, CancellationToken.None).GetAwaiter().GetResult();
                    profile.ReleaseId = runtime.Manifest.ReleaseId; profile.Save();
                }
                var start = new ProcessStartInfo(runtime.Binary, ProcessArguments.Join(args))
                    { UseShellExecute = false };
                foreach (var item in PhiRuntime.ProfileEnvironment(key, UserProfile.AgentFolder, Path.Combine(runtime.AppFolder, "tools")))
                    start.EnvironmentVariables[item.Key] = item.Value;
                Console.CancelKeyPress += (_, e) => e.Cancel = true;
                key = null;
                using (var child = Process.Start(start)) { child.WaitForExit(); return child.ExitCode; }
            }
            catch (SetupException ex) { Console.Error.WriteLine(ex.Message); return 21; }
            catch { Console.Error.WriteLine("Phi could not start. Reopen Phi Setup or contact IT."); return 22; }
        }
    }
}
