using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Exowatt.Phi.Setup;
using Newtonsoft.Json.Linq;

// Exercises the real Windows executable against a bounded loopback-only faux provider.
internal static class RuntimeSmoke
{
    private const string FixtureKey = "synthetic-phi-installer-fixture";
    public static int Run(string appFolder, string evidenceFolder)
    {
        if (WindowsIdentity.GetCurrent().IsSystem) return 740;
        var root = Path.GetFullPath(evidenceFolder); Directory.CreateDirectory(root);
        var checks = new JObject();
        try
        {
            var binary = Path.Combine(Path.GetFullPath(appFolder), "runtime", "phi.exe");
            var agent = Path.Combine(root, "agent");
            if (Directory.Exists(agent)) throw new InvalidOperationException();
            Directory.CreateDirectory(agent); Directory.SetCurrentDirectory(root);
            var marker = "PHI_READ_" + Guid.NewGuid().ToString("N");
            var file = Path.Combine(root, "read-check.txt"); File.WriteAllText(file, marker);
            using (var server = new FauxGateway(file, marker))
            {
                var models = new JObject { ["providers"] = new JObject { ["exowatt"] = new JObject {
                    ["baseUrl"] = server.Origin + "/v1", ["api"] = "openai-completions",
                    ["apiKey"] = "$EXOWATT_API_KEY", ["authHeader"] = true,
                    ["models"] = new JArray(new JObject {
                        ["id"] = "phi-setup-synthetic-model", ["name"] = "Synthetic setup model" }) } } };
                File.WriteAllText(Path.Combine(agent, "models.json"), models.ToString(), new UTF8Encoding(false));
                File.WriteAllText(Path.Combine(agent, "auth.json"),
                    "{\"exowatt\":{\"type\":\"api_key\",\"key\":\"$EXOWATT_API_KEY\"}}", new UTF8Encoding(false));
                File.WriteAllText(Path.Combine(agent, "settings.json"), new JObject {
                    ["shellPath"] = MachineSetup.FindBash(),
                    ["errorFallback"] = new JObject { ["enabled"] = false },
                    ["refusalFallback"] = new JObject { ["chain"] = new JArray() } }.ToString());
                var env = PhiRuntime.ProfileEnvironment(FixtureKey, agent,
                    Path.Combine(Path.GetFullPath(appFolder), "tools"));
                env["PI_OFFLINE"] = "1";
                var version = Execute(binary, new[] { "--version" }, env);
                checks["version"] = version.ExitCode == 0 && version.Output.Trim() == (string)JObject.Parse(File.ReadAllText(Path.Combine(Path.GetFullPath(appFolder), "runtime", "package.json")))["version"];
                var help = Execute(binary, new[] { "--help" }, env);
                checks["branded_help"] = help.ExitCode == 0 && help.Output.Contains("phi")
                    && help.Output.Contains("--provider");
                var token = Execute(binary, new[] { "auth", "token" }, env);
                // Never write this stdout to reports, logs or exception messages.
                checks["sanctioned_env_credential"] = token.ExitCode == 0
                    && token.Output.TrimEnd('\r', '\n') == FixtureKey;
                token.Output = null;
                var catalog = Execute(binary, new[] { "--list-models" }, env);
                checks["managed_catalog"] = catalog.ExitCode == 0
                    && catalog.Output.Contains("phi-setup-synthetic-model");
                ProcessResult run;
                try { run = Execute(binary, new[] { "--mode", "json", "--no-extensions", "--no-skills",
                    "--no-prompt-templates", "--tools", "read,bash,find,grep", "--no-session",
                    "--provider", "exowatt", "--model", "phi-setup-synthetic-model", "--print",
                    "Complete the synthetic installer validation using the supplied tools." }, env, 100); }
                finally
                {
                    checks["request_count"] = server.RequestCount;
                    checks["server_error_type"] = server.ErrorType;
                    checks["read_seen_at_exit"] = server.ReadSeen;
                    checks["bash_seen_at_exit"] = server.BashSeen;
                    checks["find_seen_at_exit"] = server.FindSeen;
                    checks["grep_seen_at_exit"] = server.GrepSeen;
                    File.WriteAllText(Path.Combine(root, "synthetic-last-tool-result.txt"), server.LastToolResult ?? "none");
                }
                checks["file_read"] = server.ReadSeen;
                checks["git_bash"] = server.BashSeen;
                checks["file_find"] = server.FindSeen;
                checks["file_grep"] = server.GrepSeen;
                checks["authenticated_fixture"] = server.AuthSeen;
                checks["tool_chain_completed"] = run.ExitCode == 0 && run.Output.Contains(marker);
            }
        }
        catch (Exception e) { checks["exception_type"] = e.GetType().Name; }
        var passed = checks.Properties().Count(p => p.Value.Type == JTokenType.Boolean) >= 10
            && checks.Properties().Where(p => p.Value.Type == JTokenType.Boolean).All(p => (bool)p.Value)
            && checks["exception_type"] == null;
        File.WriteAllText(Path.Combine(root, "native-runtime-result.json"), new JObject {
            ["utc"] = DateTime.UtcNow.ToString("o"), ["passed"] = passed,
            ["production_ready"] = false, ["checks"] = checks,
            ["note"] = "Real Windows Phi; loopback faux provider and synthetic data only." }.ToString());
        return passed ? 0 : 1;
    }
    private static ProcessResult Execute(string binary, string[] args,
        IDictionary<string, string> env, int seconds = 30) =>
        ProcessRunner.RunAsync(binary, args, null, env, seconds, CancellationToken.None)
            .GetAwaiter().GetResult();

    private sealed class FauxGateway : IDisposable
    {
        private readonly TcpListener listener;
        private readonly Task loop;
        private readonly string file, marker;
        private volatile bool stopped;
        private TcpClient active;
        public volatile bool ReadSeen, BashSeen, FindSeen, GrepSeen, AuthSeen;
        public volatile int RequestCount;
        public volatile string ErrorType, LastToolResult;
        public string Origin { get; }
        public FauxGateway(string file, string marker)
        {
            this.file = file; this.marker = marker;
            listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
            Origin = "http://127.0.0.1:" + ((IPEndPoint)listener.LocalEndpoint).Port;
            loop = Task.Run(() =>
            {
                try
                {
                    while (!stopped)
                    using (var client = listener.AcceptTcpClient())
                    {
                        active = client;
                        Handle(client);
                        active = null;
                    }
                }
                catch (Exception e) { if (!stopped) ErrorType = e.GetType().Name; }
            });
        }
        private void Handle(TcpClient client)
        {
            RequestCount++;
            var stream = client.GetStream(); stream.ReadTimeout = 15000; stream.WriteTimeout = 15000;
            var headers = new List<byte>();
            while (headers.Count < 64 * 1024)
            {
                var value = stream.ReadByte(); if (value < 0) throw new IOException();
                headers.Add((byte)value);
                var n = headers.Count;
                if (n >= 4 && headers[n - 4] == 13 && headers[n - 3] == 10
                    && headers[n - 2] == 13 && headers[n - 1] == 10) break;
            }
            var lines = Encoding.ASCII.GetString(headers.ToArray()).Split(new[] { "\r\n" }, StringSplitOptions.None);
            var lengthLine = lines.FirstOrDefault(x => x.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase));
            var auth = lines.FirstOrDefault(x => x.StartsWith("Authorization:", StringComparison.OrdinalIgnoreCase));
            if (auth == null || auth.Substring(auth.IndexOf(':') + 1).Trim() != "Bearer " + FixtureKey)
                throw new InvalidOperationException("Synthetic fixture authentication failed.");
            AuthSeen = true;
            var length = int.Parse(lengthLine?.Substring(lengthLine.IndexOf(':') + 1).Trim() ?? "0");
            if (length <= 0 || length > 2 * 1024 * 1024) throw new InvalidOperationException();
            var bytes = new byte[length]; var read = 0;
            while (read < length)
            {
                var count = stream.Read(bytes, read, length - read); if (count == 0) throw new IOException();
                read += count;
            }
            var request = JObject.Parse(Encoding.UTF8.GetString(bytes));
            foreach (var message in request["messages"] as JArray ?? new JArray())
            {
                if ((string)message["role"] != "tool") continue;
                var id = (string)message["tool_call_id"];
                var content = message["content"]?.ToString() ?? "";
                LastToolResult = (id ?? "unknown") + ": " + content.Substring(0, Math.Min(content.Length, 4096));
                if (id == "setup-read" && content.Contains(marker)) ReadSeen = true;
                if (id == "setup-bash" && content.Contains("PHI_BASH_OK")) BashSeen = true;
                if (id == "setup-find" && content.Contains("read-check.txt")) FindSeen = true;
                if (id == "setup-grep" && content.Contains(marker)) GrepSeen = true;
            }
            JObject delta; string finish;
            if (RequestCount > 8)
            {
                delta = new JObject { ["role"] = "assistant", ["content"] = "Synthetic tool validation failed." };
                finish = "stop";
            }
            else if (!ReadSeen)
            {
                delta = Tool("setup-read", "read", new JObject { ["path"] = file }); finish = "tool_calls";
            }
            else if (!BashSeen)
            {
                delta = Tool("setup-bash", "bash", new JObject { ["command"] = "printf PHI_BASH_OK" }); finish = "tool_calls";
            }
            else if (!FindSeen)
            {
                delta = Tool("setup-find", "find", new JObject {
                    ["pattern"] = "read-check.txt", ["path"] = Path.GetDirectoryName(file) });
                finish = "tool_calls";
            }
            else if (!GrepSeen)
            {
                delta = Tool("setup-grep", "grep", new JObject {
                    ["pattern"] = marker, ["path"] = Path.GetDirectoryName(file), ["glob"] = "read-check.txt" });
                finish = "tool_calls";
            }
            else { delta = new JObject { ["role"] = "assistant", ["content"] = marker }; finish = "stop"; }
            var chunk = new JObject { ["id"] = "synthetic-installer-stream", ["object"] = "chat.completion.chunk",
                ["created"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(), ["model"] = "phi-setup-synthetic-model",
                ["choices"] = new JArray(new JObject { ["index"] = 0, ["delta"] = delta, ["finish_reason"] = null }) };
            var done = new JObject { ["id"] = "synthetic-installer-stream", ["object"] = "chat.completion.chunk",
                ["created"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds(), ["model"] = "phi-setup-synthetic-model",
                ["choices"] = new JArray(new JObject { ["index"] = 0, ["delta"] = new JObject(), ["finish_reason"] = finish }),
                ["usage"] = new JObject { ["prompt_tokens"] = 8, ["completion_tokens"] = 2, ["total_tokens"] = 10 } };
            var body = Encoding.UTF8.GetBytes("data: " + chunk.ToString(Newtonsoft.Json.Formatting.None)
                + "\n\ndata: " + done.ToString(Newtonsoft.Json.Formatting.None) + "\n\ndata: [DONE]\n\n");
            var header = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: "
                + body.Length + "\r\n\r\n");
            stream.Write(header, 0, header.Length); stream.Write(body, 0, body.Length); stream.Flush();
        }
        private static JObject Tool(string id, string name, JObject arguments) => new JObject {
            ["role"] = "assistant", ["tool_calls"] = new JArray(new JObject {
                ["index"] = 0, ["id"] = id, ["type"] = "function", ["function"] = new JObject {
                    ["name"] = name, ["arguments"] = arguments.ToString(Newtonsoft.Json.Formatting.None) } }) };
        public void Dispose()
        {
            stopped = true; listener.Stop(); active?.Close();
            try { loop.Wait(TimeSpan.FromSeconds(2)); } catch { }
        }
    }
}
