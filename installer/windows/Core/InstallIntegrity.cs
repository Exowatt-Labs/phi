using System;
using System.Collections.Generic;
using System.IO;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Newtonsoft.Json.Linq;
namespace Exowatt.Phi.Setup
{
    public static class InstallIntegrity
    {
        public const string Product = "exowatt-phi-windows-v1";
        public static void Verify(string folder)
        {
            var root = Path.GetFullPath(folder);
            var manifest = Path.Combine(root, "install-manifest.json");
            if (!File.Exists(manifest) || new FileInfo(manifest).Length > 1024 * 1024)
                throw new SetupException("The installed file manifest is missing or invalid. Repair Phi.");
            JObject j;
            try { j = JObject.Parse(File.ReadAllText(manifest)); }
            catch { throw new SetupException("The installed file manifest is invalid. Repair Phi."); }
            if ((string)j["product"] != Product || (int?)j["schemaVersion"] != 1
                || !(j["files"] is JArray files) || files.Count == 0 || files.Count > 2000)
                throw new SetupException("The installed file manifest is invalid. Repair Phi.");
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var entry in files)
            {
                var relative = (string)entry["path"]; var expected = (string)entry["sha256"];
                if (string.IsNullOrEmpty(relative)
                    || !Regex.IsMatch(relative, @"^[A-Za-z0-9_@.+-]+(/[A-Za-z0-9_@.+-]+)*$")
                    || relative.Split('/').AnyBadSegment() || !seen.Add(relative)
                    || !Regex.IsMatch(expected ?? "", "^[a-f0-9]{64}$"))
                    throw new SetupException("The installed file manifest has an unsafe entry. Repair Phi.");
                var path = Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));
                if (!File.Exists(path)) throw new SetupException("An installed Phi file is missing. Repair Phi.");
                for (var p = new FileInfo(path) as FileSystemInfo; p != null; )
                {
                    if ((p.Attributes & FileAttributes.ReparsePoint) != 0)
                        throw new SetupException("An installed Phi path is linked. Repair Phi.");
                    if (string.Equals(p.FullName, root, StringComparison.OrdinalIgnoreCase)) break;
                    p = p is FileInfo file ? file.Directory : ((DirectoryInfo)p).Parent;
                }
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                using (var hash = SHA256.Create())
                    if (BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant() != expected)
                        throw new SetupException("An installed Phi file failed its checksum. Repair Phi.");
            }
        }
        public static void VerifyPackage(string folder, string packageFolder)
        {
            Verify(folder);
            var expected = File.ReadAllText(Path.Combine(packageFolder, "install-manifest.json"));
            var installed = File.ReadAllText(Path.Combine(folder, "install-manifest.json"));
            if (!string.Equals(expected, installed, StringComparison.Ordinal))
                throw new SetupException("The installed version belongs to a different package. Repair is required.");
        }
        private static bool AnyBadSegment(this string[] segments)
        {
            foreach (var segment in segments) if (segment == "." || segment == "..") return true;
            return false;
        }
    }
}
