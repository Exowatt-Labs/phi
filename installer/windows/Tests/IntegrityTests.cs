using System;
using System.IO;
using System.Security.Cryptography;
using Exowatt.Phi.Setup;
using Newtonsoft.Json.Linq;
using Xunit;

public class IntegrityTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "phi-integrity-" + Guid.NewGuid().ToString("N"));
    public IntegrityTests() { Directory.CreateDirectory(root); }
    private string Package(string name, string source)
    {
        var folder = Path.Combine(root, name); Directory.CreateDirectory(folder);
        File.WriteAllText(Path.Combine(folder, "fixture.txt"), "synthetic installer fixture");
        var hash = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(Path.Combine(folder, "fixture.txt")))).ToLowerInvariant();
        File.WriteAllText(Path.Combine(folder, "install-manifest.json"), new JObject {
            ["schemaVersion"] = 1, ["product"] = InstallIntegrity.Product, ["sourceCommit"] = source,
            ["files"] = new JArray(new JObject { ["path"] = "fixture.txt", ["sha256"] = hash }) }.ToString());
        return folder;
    }
    [Fact] public void Same_package_can_be_reused()
        => InstallIntegrity.VerifyPackage(Package("installed", "first"), Package("candidate", "first"));
    [Fact] public void Different_package_at_same_version_requires_repair()
        => Assert.Throws<SetupException>(() => InstallIntegrity.VerifyPackage(
            Package("installed", "first"), Package("candidate", "second")));
    [Fact] public void Corruption_requires_repair()
    {
        var installed = Package("installed", "first");
        File.AppendAllText(Path.Combine(installed, "fixture.txt"), "corrupt");
        Assert.Throws<SetupException>(() => InstallIntegrity.Verify(installed));
    }
    public void Dispose() => Directory.Delete(root, true);
}
