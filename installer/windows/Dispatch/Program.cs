using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using Exowatt.Phi.Setup;
internal static class Dispatch
{
    [STAThread]
    private static int Main(string[] args)
    {
        try
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "Exowatt", "Phi");
            using (var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Exowatt\Phi"))
            {
                if (key == null || (string)key.GetValue("Product") != "exowatt-phi-windows-v1")
                    throw new InvalidOperationException();
                var version = key.GetValue("Version") as string;
                if (!Regex.IsMatch(version ?? "", @"^\d+\.\d+\.\d+$")) throw new InvalidOperationException();
                var folder = Path.Combine(root, "versions", version);
                if (!string.Equals(folder, key.GetValue("CurrentRoot") as string,
                    StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException();
                for (var p = new DirectoryInfo(folder); p != null; p = p.Parent)
                    if (!p.Exists || (p.Attributes & FileAttributes.ReparsePoint) != 0)
                        throw new InvalidOperationException();
#if GUI_DISPATCH
                var target = Path.Combine(folder, "PhiSetup.exe");
                if (!File.Exists(target) || (File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException();
                Process.Start(new ProcessStartInfo(target, ProcessArguments.Join(args)) { UseShellExecute = true });
                return 0;
#else
                var target = Path.Combine(folder, "phi.exe");
                if (!File.Exists(target) || (File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException();
                Console.CancelKeyPress += (_, e) => e.Cancel = true;
                using (var process = Process.Start(new ProcessStartInfo(target, ProcessArguments.Join(args))
                    { UseShellExecute = false })) { process.WaitForExit(); return process.ExitCode; }
#endif
            }
        }
        catch
        {
#if GUI_DISPATCH
            System.Windows.Forms.MessageBox.Show("Phi's installed version is missing or invalid. Run the approved installer to repair it.",
                "Phi Setup", System.Windows.Forms.MessageBoxButtons.OK, System.Windows.Forms.MessageBoxIcon.Information);
#else
            Console.Error.WriteLine("Phi's installed version is missing or invalid. Run the approved installer to repair it.");
#endif
            return 21;
        }
    }
}
