using System;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Newtonsoft.Json.Linq;

namespace Exowatt.Phi.Setup
{
    public sealed class PayloadManifest
    {
        public string Version { get; private set; }
        public string ReleaseId { get; private set; }
        public string Commit { get; private set; }
        public string RuntimeArchive { get; private set; }
        public string RuntimeSha256 { get; private set; }

        public static PayloadManifest Load(string folder, bool verifyFiles = true)
        {
            try
            {
                var j = JObject.Parse(File.ReadAllText(Path.Combine(folder, "payload.json")));
                var p = new PayloadManifest { Version = (string)j["version"],
                    ReleaseId = (string)j["releaseId"], Commit = (string)j["commit"],
                    RuntimeArchive = (string)j["runtime"]?["file"],
                    RuntimeSha256 = (string)j["runtime"]?["sha256"] };
                if ((int?)j["schemaVersion"] != 2
                    || (string)j["runtime"]?["platform"] != "windows-x64"
                    || !Regex.IsMatch(p.Version ?? "", @"^\d+\.\d+\.\d+-exo\.\d+$")
                    || !Regex.IsMatch(p.Commit ?? "", "^[a-f0-9]{40}$")
                    || !Regex.IsMatch(p.ReleaseId ?? "", "^[0-9A-Za-z.+-]{1,160}$")
                    || !Regex.IsMatch(p.ReleaseId, "^" + Regex.Escape(p.Version) + @"\+"
                        + p.Commit.Substring(0, 12) + @"\.source\.windows-x64$"))
                    throw new SetupException("Installer release identity is invalid.");
                ValidateFileName(p.RuntimeArchive, p.RuntimeSha256);
                if (verifyFiles) p.VerifyFiles(folder);
                return p;
            }
            catch (SetupException) { throw; }
            catch { throw new SetupException("Installer payload is missing or invalid. Reinstall from the approved package."); }
        }

        public void VerifyFiles(string folder)
        {
            VerifyPinnedFile(folder, RuntimeArchive, RuntimeSha256);
        }

        private static void ValidateFileName(string name, string expected)
        {
            if (string.IsNullOrEmpty(name) || name != Path.GetFileName(name)
                || name.Contains("..") || name.IndexOfAny(new[] { '/', '\\', ':' }) >= 0
                || !Regex.IsMatch(expected ?? "", "^[a-f0-9]{64}$"))
                throw new SetupException("Installer file identity is invalid.");
        }

        public static void VerifyPinnedFile(string folder, string name, string expected)
        {
            ValidateFileName(name, expected);
            var path = Path.Combine(folder, name);
            if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new SetupException("Installer payload is missing or linked. Repair the installation.");
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var hash = SHA256.Create())
            {
                var actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                if (actual != expected)
                    throw new SetupException("Installer payload checksum failed. Repair from the approved package.");
            }
        }
    }
}
