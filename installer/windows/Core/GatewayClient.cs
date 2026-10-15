using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Newtonsoft.Json.Linq;

namespace Exowatt.Phi.Setup
{
    public sealed class SetupException : Exception
    {
        public SetupException(string message) : base(message) { }
    }

    // Request errors contain no key, request headers, response body or upstream exception text.
    public sealed class GatewayClient : IDisposable
    {
        public const string Origin = "https://llm.dev.exowatt.com";
        private readonly HttpClient client;
        private const int MaxResponseBytes = 1024 * 1024;

        public GatewayClient() : this(new HttpClientHandler { AllowAutoRedirect = false }) { }
        public GatewayClient(HttpMessageHandler handler)
        {
            client = new HttpClient(handler) { BaseAddress = new Uri(Origin),
                Timeout = TimeSpan.FromSeconds(45) };
        }

        public static void ValidateKey(string key)
        {
            if (string.IsNullOrEmpty(key) || key.Length < 8 || key.Length > 1024
                || key.Any(char.IsWhiteSpace) || key.Any(char.IsControl))
                throw new SetupException("Paste the complete LiteLLM key, without spaces or line breaks.");
        }

        public async Task<IReadOnlyList<string>> ModelsAsync(string key, CancellationToken cancel)
        {
            ValidateKey(key);
            using (var request = new HttpRequestMessage(HttpMethod.Get, "/v1/models"))
            {
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
                var text = await SendAsync(request, cancel).ConfigureAwait(false);
                try
                {
                    var data = JObject.Parse(text)["data"] as JArray;
                    if (data == null) throw new SetupException("The gateway returned no model catalog.");
                    var ids = data.Select(x => (string)x["id"])
                        .Where(ValidModelId).Distinct(StringComparer.Ordinal)
                        .OrderBy(x => x, StringComparer.Ordinal).ToArray();
                    if (ids.Length == 0) throw new SetupException("This key has no available models. Ask for model access.");
                    return ids;
                }
                catch (SetupException) { throw; }
                catch { throw new SetupException("The gateway returned an invalid model catalog."); }
            }
        }

        public async Task ProbeAsync(string key, string model, CancellationToken cancel)
        {
            ValidateKey(key);
            if (!ValidModelId(model)) throw new SetupException("Choose a model from the gateway catalog.");
            var body = new JObject
            {
                ["model"] = model, ["stream"] = false, ["max_tokens"] = 64,
                ["messages"] = new JArray(new JObject { ["role"] = "user",
                    ["content"] = "Call phi_setup_probe with status ready. This is a synthetic installer check." }),
                ["tools"] = new JArray(new JObject { ["type"] = "function", ["function"] =
                    new JObject { ["name"] = "phi_setup_probe", ["description"] = "Installer connectivity check",
                        ["parameters"] = new JObject { ["type"] = "object",
                            ["properties"] = new JObject { ["status"] = new JObject {
                                ["type"] = "string", ["enum"] = new JArray("ready") } },
                            ["required"] = new JArray("status"), ["additionalProperties"] = false } } }),
                ["tool_choice"] = new JObject { ["type"] = "function", ["function"] =
                    new JObject { ["name"] = "phi_setup_probe" } }
            };
            using (var request = new HttpRequestMessage(HttpMethod.Post, "/v1/chat/completions"))
            {
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
                request.Content = new StringContent(body.ToString(), Encoding.UTF8, "application/json");
                var text = await SendAsync(request, cancel).ConfigureAwait(false);
                try
                {
                    var calls = JObject.Parse(text)["choices"]?[0]?["message"]?["tool_calls"] as JArray;
                    if (calls == null || !calls.Any(x => (string)x["function"]?["name"] == "phi_setup_probe"
                        && (string)JObject.Parse((string)x["function"]["arguments"])["status"] == "ready"))
                        throw new SetupException("The model did not complete the tool check. Choose another coding model.");
                }
                catch (SetupException) { throw; }
                catch { throw new SetupException("The model returned an invalid tool-check response."); }
            }
        }

        public static bool ValidModelId(string value) => !string.IsNullOrWhiteSpace(value)
            && value.Length <= 200 && !value.Any(char.IsControl);

        private async Task<string> SendAsync(HttpRequestMessage request, CancellationToken cancel)
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            deadline.CancelAfter(TimeSpan.FromSeconds(45));
            try
            {
                using (var response = await client.SendAsync(request,
                    HttpCompletionOption.ResponseHeadersRead, deadline.Token).ConfigureAwait(false))
                {
                    if (response.StatusCode == HttpStatusCode.Unauthorized)
                        throw new SetupException("The gateway rejected the key. Check it or mint a new one.");
                    if (response.StatusCode == HttpStatusCode.Forbidden)
                        throw new SetupException("This key is not allowed to use this route or model.");
                    if ((int)response.StatusCode == 429)
                        throw new SetupException("The key's rate or budget limit was reached. Try again later.");
                    if (!response.IsSuccessStatusCode)
                        throw new SetupException("Gateway check failed (HTTP " + (int)response.StatusCode
                            + "). Check your network and key permissions, then retry.");
                    if (response.Content.Headers.ContentLength > MaxResponseBytes)
                        throw new SetupException("The gateway response exceeded the setup size limit.");
                    using (var stream = await response.Content.ReadAsStreamAsync().ConfigureAwait(false))
                    using (var buffer = new MemoryStream())
                    {
                        var bytes = new byte[8192]; int count;
                        while ((count = await stream.ReadAsync(bytes, 0, bytes.Length, deadline.Token)
                            .ConfigureAwait(false)) != 0)
                        {
                            if (buffer.Length + count > MaxResponseBytes)
                                throw new SetupException("The gateway response exceeded the setup size limit.");
                            buffer.Write(bytes, 0, count);
                        }
                        return Encoding.UTF8.GetString(buffer.ToArray());
                    }
                }
            }
            catch (SetupException) { throw; }
            catch (OperationCanceledException)
            {
                if (cancel.IsCancellationRequested) throw;
                throw new SetupException("The gateway check timed out. Connect to the Exowatt network and retry.");
            }
            catch { throw new SetupException("Cannot reach the gateway securely. Connect to Exowatt or VPN and retry."); }
        }
        public void Dispose() => client.Dispose();
    }
}
