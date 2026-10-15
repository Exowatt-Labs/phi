using System;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Exowatt.Phi.Setup;
using Xunit;

public class GatewayTests
{
    private const string Key = "synthetic-test-only-key";
    private sealed class Handler : HttpMessageHandler
    {
        public Func<HttpRequestMessage, HttpResponseMessage> Response;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancel)
            => Task.FromResult(Response(request));
    }

    [Fact]
    public async Task Catalog_uses_fixed_tls_origin_and_auth_header_and_filters_invalid_models()
    {
        using var client = new GatewayClient(new Handler { Response = r =>
        {
            Assert.Equal("https://llm.dev.exowatt.com/v1/models", r.RequestUri.ToString());
            Assert.Equal("Bearer", r.Headers.Authorization.Scheme);
            Assert.Equal(Key, r.Headers.Authorization.Parameter);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(
                "{\"data\":[{\"id\":\"sol\"},{\"id\":\"auto\"},{\"id\":\"sol\"},{\"id\":\"bad\\nmodel\"}]}") };
        }});
        Assert.Equal(new[] { "auto", "sol" }, await client.ModelsAsync(Key, CancellationToken.None));
    }

    [Theory]
    [InlineData(401, "rejected")]
    [InlineData(403, "not allowed")]
    [InlineData(429, "limit")]
    [InlineData(500, "HTTP 500")]
    [InlineData(302, "HTTP 302")]
    public async Task Errors_do_not_echo_gateway_bodies_or_keys(int status, string message)
    {
        using var client = new GatewayClient(new Handler { Response = _ =>
            new HttpResponseMessage((HttpStatusCode)status) { Content = new StringContent(Key) } });
        var e = await Assert.ThrowsAsync<SetupException>(() => client.ModelsAsync(Key, CancellationToken.None));
        Assert.Contains(message, e.Message);
        Assert.DoesNotContain(Key, e.ToString());
    }

    [Theory]
    [InlineData(null)] [InlineData("")] [InlineData("short")]
    [InlineData("has space in key")] [InlineData("line\nbreak-key")]
    public void Invalid_key_is_refused_without_echo(string key)
        => Assert.Throws<SetupException>(() => GatewayClient.ValidateKey(key));

    [Fact]
    public async Task Empty_catalog_is_not_ready()
    {
        using var client = new GatewayClient(new Handler { Response = _ =>
            new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{\"data\":[]}") } });
        await Assert.ThrowsAsync<SetupException>(() => client.ModelsAsync(Key, CancellationToken.None));
    }

    [Fact]
    public async Task A_tool_call_is_required_to_mark_the_probe_successful()
    {
        using var client = new GatewayClient(new Handler { Response = _ =>
            new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(
                "{\"choices\":[{\"message\":{\"content\":\"ready\"}}]}") } });
        await Assert.ThrowsAsync<SetupException>(() => client.ProbeAsync(Key, "auto", CancellationToken.None));
    }

    [Fact]
    public void Catalog_contains_a_reference_and_no_key()
    {
        var catalog = ManagedCatalog.Create("auto").ToString();
        Assert.Contains("$EXOWATT_API_KEY", catalog);
        Assert.DoesNotContain(Key, catalog);
    }
}
