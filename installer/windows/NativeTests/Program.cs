using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;
using Exowatt.Phi.Setup;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
internal static class NativeTests
{
    private static readonly Dictionary<string, string> Results = new Dictionary<string, string>();
    private static void Check(string name, Action run)
    {
        try { run(); Results[name] = "passed"; }
        catch (Exception e) { Results[name] = "failed: " + e.GetType().Name; }
    }
    private static void Require(bool value) { if (!value) throw new InvalidOperationException(); }
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 4 && args[0] == "--connection")
            return ConnectionSmoke.Run(args[1], args[2], args[3]);
        if (args.Length == 3 && args[0] == "--runtime")
            return RuntimeSmoke.Run(args[1], args[2]);
        if (args.Length > 0 && args[0] == "--echo")
        { Console.OutputEncoding = new System.Text.UTF8Encoding(false); Console.Write(JsonConvert.SerializeObject(args.Skip(1))); return 0; }
        if (args.Length > 0 && args[0] == "--output-child")
        { Thread.Sleep(6000); return 0; }
        if (args.Length > 0 && args[0] == "--spawn-output-child")
        {
            Process.Start(new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "--output-child")
                { UseShellExecute = false, CreateNoWindow = true });
            Console.Write("parent-exited"); return 0;
        }
        if (args.Length > 0 && args[0] == "--sleep") { Thread.Sleep(30000); return 0; }
        if (args.Length != 2 || (args[0] != "--user" && args[0] != "--system")) return 2;
        var folder = Path.GetFullPath(args[1]); Directory.CreateDirectory(folder);
        var identity = WindowsIdentity.GetCurrent();
        if ((args[0] == "--system") != identity.IsSystem) return 2;
        if (args[0] == "--system")
        {
            Check("system_context", () => Require(identity.IsSystem));
            Check("system_cannot_store_user_key", () =>
            {
                try { SecretStore.Save("synthetic-system-test-only"); throw new InvalidOperationException(); }
                catch (SetupException) { }
            });
            Check("system_cannot_configure_user_profile", () =>
            {
                try { UserProfile.PrepareFolder(); throw new InvalidOperationException(); }
                catch (SetupException) { }
            });
        }
        else
        {
            Check("normal_interactive_user", () => Require(!identity.IsSystem
                && Process.GetCurrentProcess().SessionId != 0
                && !new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)));
            Check("credential_roundtrip_and_cleanup", () =>
            {
                Require(SecretStore.Get() == null);
                const string key = "synthetic-credential-roundtrip-only";
                try { SecretStore.Save(key); Require(SecretStore.Get() == key); }
                finally { if (SecretStore.Get() == key) SecretStore.Forget(); }
                Require(SecretStore.Get() == null);
            });
            Check("native_argument_roundtrip", () =>
            {
                var values = new[] { "", "space value", "quote\"value", @"C:\trailing\",
                    "literal & | " + (char)96 + " $(not-a-command)", "Unicode Φ" };
                var result = ProcessRunner.RunAsync(Assembly.GetExecutingAssembly().Location,
                    new[] { "--echo" }.Concat(values).ToArray(), null, null, 10,
                    CancellationToken.None).GetAwaiter().GetResult();
                Require(result.ExitCode == 0);
                Require(JsonConvert.DeserializeObject<string[]>(result.Output.TrimStart('\uFEFF')).SequenceEqual(values));
            });
            Check("blocked_stdin_is_bounded", () =>
            {
                var timer = Stopwatch.StartNew();
                try
                {
                    ProcessRunner.RunAsync(Assembly.GetExecutingAssembly().Location,
                        new[] { "--sleep" }, new string('x', 1024 * 1024), null, 1,
                        CancellationToken.None).GetAwaiter().GetResult();
                    throw new InvalidOperationException();
                }
                catch (SetupException) { Require(timer.Elapsed < TimeSpan.FromSeconds(10)); }
            });
            Check("inherited_output_pipe_is_bounded", () =>
            {
                var timer = Stopwatch.StartNew();
                try
                {
                    ProcessRunner.RunAsync(Assembly.GetExecutingAssembly().Location,
                        new[] { "--spawn-output-child" }, null, null, 1,
                        CancellationToken.None).GetAwaiter().GetResult();
                    throw new InvalidOperationException();
                }
                catch (SetupException) { Require(timer.Elapsed < TimeSpan.FromSeconds(4)); }
            });
            Check("ui_masking_and_layout", () =>
            {
                Application.EnableVisualStyles(); Application.SetCompatibleTextRenderingDefault(false);
                using (var form = new SetupForm())
                {
                    form.Show(); Application.DoEvents(); form.PerformLayout();
                    Capture(form, Path.Combine(folder, "welcome.png"));
                    typeof(SetupForm).GetMethod("ShowStage", BindingFlags.Instance | BindingFlags.NonPublic)
                        .Invoke(form, new object[] { 1 });
                    Application.DoEvents(); form.PerformLayout();
                    var key = (TextBox)typeof(SetupForm).GetField("key", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(form);
                    Require(key.UseSystemPasswordChar);
                    key.Text = "synthetic-layout-only-not-a-real-key";
                    Require(key.Right <= key.Parent.ClientSize.Width);
                    Require(!((ScrollableControl)key.Parent).HorizontalScroll.Visible);
                    var title = (Label)typeof(SetupForm).GetField("title", BindingFlags.Instance | BindingFlags.NonPublic).GetValue(form);
                    title.Text = "LAYOUT TEST · No live key";
                    Capture(form, Path.Combine(folder, "connection-layout-only.png"));
                    form.Close();
                }
            });
        }
        var report = new JObject { ["utc"] = DateTime.UtcNow.ToString("o"),
            ["session"] = Process.GetCurrentProcess().SessionId, ["system"] = identity.IsSystem,
            ["results"] = JObject.FromObject(Results), ["production_ready"] = false,
            ["note"] = "Synthetic native checks; not an MDM pilot or a live harness result." };
        File.WriteAllText(Path.Combine(folder, "native-tests-" + args[0].Substring(2) + ".json"), report.ToString());
        return Results.Values.All(x => x == "passed") ? 0 : 1;
    }
    private static void Capture(Form form, string path)
    {
        using (var image = new Bitmap(form.Width, form.Height))
        { form.DrawToBitmap(image, new Rectangle(Point.Empty, image.Size)); image.Save(path); }
    }
}
