using System;
using System.IO;
using System.Linq;
using System.Threading;
using Exowatt.Phi.Setup;
using Newtonsoft.Json.Linq;

// Leaves a public synthetic fixture only between explicit lifecycle begin/end invocations.
internal static class ConnectionSmoke
{
    private const string Key = "synthetic-lifecycle-credential-only";
    private static readonly string[] Names = { "models.json", "settings.json", "auth.json" };
    public static int Run(string mode, string app, string evidence)
    {
        var report = new JObject();
        try
        {
            InteractiveUser.RequireOwner(); Directory.CreateDirectory(evidence);
            var state = Path.Combine(evidence, "connection-fixture.json");
            if (mode == "begin")
            {
                if (File.Exists(state) || SecretStore.Get() != null || UserProfile.Load() != null
                    || Names.Any(n => File.Exists(Path.Combine(UserProfile.AgentFolder, n))))
                    throw new InvalidOperationException("Existing user configuration is retained.");
                var runtime = new PhiRuntime(app);
                runtime.PrepareAsync(null, CancellationToken.None).GetAwaiter().GetResult();
                runtime.SaveConnectionAsync(Key, "phi-setup-synthetic-model", CancellationToken.None)
                    .GetAwaiter().GetResult();
                var files = new JArray();
                foreach (var file in Names.Select(n => Path.Combine(UserProfile.AgentFolder, n))
                    .Concat(new[] { Path.Combine(UserProfile.Folder, "connection.json") }))
                {
                    var info = new FileInfo(file);
                    // No credential-file reads, snapshots or key serialization.
                    files.Add(new JObject { ["path"] = file, ["length"] = info.Length,
                        ["writtenTicks"] = info.LastWriteTimeUtc.Ticks });
                }
                File.WriteAllText(state, files.ToString());
                var token = ProcessRunner.RunAsync(Path.Combine(app, "phi.exe"), new[] { "auth", "token" },
                    null, null, 30, CancellationToken.None).GetAwaiter().GetResult();
                report["launcher_credential_reference"] = token.ExitCode == 0
                    && token.Output.TrimEnd('\r', '\n') == Key;
                token.Output = null;
                report["synthetic_credential_saved"] = SecretStore.Get() == Key;
            }
            else if (mode == "end")
            {
                var files = JArray.Parse(File.ReadAllText(state));
                var allowed = Names.Select(n => Path.Combine(UserProfile.AgentFolder, n))
                    .Concat(new[] { Path.Combine(UserProfile.Folder, "connection.json") }).ToArray();
                if (files.Count != allowed.Length || files.Any(x => !allowed.Contains((string)x["path"])))
                    throw new InvalidOperationException("Invalid lifecycle fixture inventory.");
                report["user_connection_retained"] = UserProfile.Load()?.Model == "phi-setup-synthetic-model";
                report["user_credential_retained"] = SecretStore.Get() == Key;
                foreach (var file in files)
                {
                    var info = new FileInfo((string)file["path"]);
                    if (!info.Exists || info.Length != (long)file["length"]
                        || info.LastWriteTimeUtc.Ticks != (long)file["writtenTicks"])
                        throw new InvalidOperationException("Concurrent user edits retained; inspect the fixture.");
                }
                if (SecretStore.Get() != Key) throw new InvalidOperationException("Credential differs; retained.");
                SecretStore.Forget();
                foreach (var file in files) File.Delete((string)file["path"]);
                report["synthetic_fixture_cleaned"] = SecretStore.Get() == null && UserProfile.Load() == null;
                File.Delete(state);
            }
            else return 2;
        }
        catch (Exception e) { report["exception_type"] = e.GetType().Name; }
        var passed = report.Count >= 2 && report.Properties().All(p => p.Value.Type == JTokenType.Boolean && (bool)p.Value);
        File.WriteAllText(Path.Combine(evidence, "connection-" + mode + ".json"), new JObject {
            ["utc"] = DateTime.UtcNow.ToString("o"), ["passed"] = passed,
            ["production_ready"] = false, ["checks"] = report }.ToString());
        return passed ? 0 : 1;
    }
}
