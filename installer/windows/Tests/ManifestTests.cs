using System;
using System.IO;
using System.Security.Cryptography;
using Exowatt.Phi.Setup;
using Newtonsoft.Json.Linq;
using Xunit;

public class ManifestTests : IDisposable
{
    private readonly string folder = Path.Combine(Path.GetTempPath(), "phi-payload-test-" + Guid.NewGuid().ToString("N"));
    private JObject manifest;
    public ManifestTests()
    {
        Directory.CreateDirectory(folder);
        File.WriteAllText(Path.Combine(folder, "runtime.zip"), "synthetic runtime bytes");
        string Hash(string name) => Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(Path.Combine(folder, name)))).ToLowerInvariant();
        manifest = new JObject { ["schemaVersion"] = 2, ["version"] = "0.83.0-exo.67",
            ["releaseId"] = "0.83.0-exo.67+aaaaaaaaaaaa.source.windows-x64", ["commit"] = new string('a', 40),
            ["runtime"] = new JObject { ["file"] = "runtime.zip", ["sha256"] = Hash("runtime.zip"), ["platform"] = "windows-x64" } };
    }
    private void Save() => File.WriteAllText(Path.Combine(folder, "payload.json"), manifest.ToString());
    public void Dispose() => Directory.Delete(folder, true);

    [Fact] public void Matched_release_identity_and_files_pass()
    {
        Save(); Assert.Equal("0.83.0-exo.67+aaaaaaaaaaaa.source.windows-x64", PayloadManifest.Load(folder).ReleaseId);
    }
    [Theory] [InlineData("runtime.zip")]
    public void Modified_payload_is_refused(string name)
    {
        Save(); File.AppendAllText(Path.Combine(folder, name), "changed");
        Assert.Throws<SetupException>(() => PayloadManifest.Load(folder));
    }
    [Theory] [InlineData("../runtime.zip")] [InlineData("C:runtime.zip")]
    [InlineData("x/runtime.zip")] [InlineData("x\\runtime.zip")]
    public void Payload_paths_cannot_escape_the_owned_folder(string name)
    {
        manifest["runtime"]["file"] = name; Save();
        Assert.Throws<SetupException>(() => PayloadManifest.Load(folder));
    }
    [Fact] public void Missing_file_is_refused()
    {
        Save(); File.Delete(Path.Combine(folder, "runtime.zip"));
        Assert.Throws<SetupException>(() => PayloadManifest.Load(folder));
    }
    [Theory] [InlineData("releaseId", "different-release")] [InlineData("commit", "short")]
    [InlineData("version", "999.1.1-exo.4")]
    public void Contradictory_or_malformed_identity_is_refused(string field, string value)
    {
        manifest[field] = value; Save(); Assert.Throws<SetupException>(() => PayloadManifest.Load(folder));
    }
}
