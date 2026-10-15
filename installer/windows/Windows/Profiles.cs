using System;
using System.IO;
using System.Security.AccessControl;
using System.Security.Principal;
using Newtonsoft.Json.Linq;
namespace Exowatt.Phi.Setup
{
    public sealed class UserProfile
    {
        public string ReleaseId, Model;
        public static string Folder => Path.Combine(Environment.GetFolderPath(
            Environment.SpecialFolder.LocalApplicationData), "Exowatt", "Phi");
        public static string UserSid => WindowsIdentity.GetCurrent().User.Value;
        public static string AgentFolder => Path.Combine(Folder, "agent");
        public const string Product = "exowatt-phi-windows-v1";
        public static void RequireOwnedDirectory(string path)
        {
            for (var p = new DirectoryInfo(Path.GetFullPath(path)); p != null; p = p.Parent)
                if (p.Exists && (p.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new SetupException("Phi's setup folder is linked. Choose a normal local Windows profile.");
        }
        public static void PrepareFolder()
        {
            if (WindowsIdentity.GetCurrent().IsSystem)
                throw new SetupException("Sign in to Windows and open Phi Setup. User setup cannot run as SYSTEM.");
            RequireOwnedDirectory(Folder); Directory.CreateDirectory(Folder);
            var security = new DirectorySecurity(); security.SetAccessRuleProtection(true, false);
            foreach (var sid in new[] { WindowsIdentity.GetCurrent().User,
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
                security.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            security.SetOwner(WindowsIdentity.GetCurrent().User);
            new DirectoryInfo(Folder).SetAccessControl(security);
        }
        public static UserProfile Load()
        {
            RequireOwnedDirectory(Folder);
            var path = Path.Combine(Folder, "connection.json"); if (!File.Exists(path)) return null;
            try
            {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0
                    || new FileInfo(path).Length > 8192) throw new FormatException();
                var j = JObject.Parse(File.ReadAllText(path));
                if ((string)j["product"] != Product || (string)j["userSid"] != UserSid
                    || !GatewayClient.ValidModelId((string)j["model"])) throw new FormatException();
                var release = (string)j["releaseId"];
                if (string.IsNullOrEmpty(release) || release.Length > 160
                    || release.IndexOfAny(new[] { '/', '\\', ':', char.MinValue }) >= 0)
                    throw new FormatException();
                return new UserProfile { ReleaseId = release, Model = (string)j["model"] };
            }
            catch { throw new SetupException("Phi's connection settings are invalid. Reconnect in Phi Setup; your sessions are retained."); }
        }
        public void Save()
        {
            PrepareFolder();
            var path = Path.Combine(Folder, "connection.json");
            var temp = Path.Combine(Folder, ".connection-" + Guid.NewGuid().ToString("N") + ".json");
            var j = new JObject { ["schemaVersion"] = 1, ["product"] = Product,
                ["userSid"] = UserSid,
                ["releaseId"] = ReleaseId, ["model"] = Model };
            File.WriteAllText(temp, j.ToString());
            if (File.Exists(path)) File.Replace(temp, path, null); else File.Move(temp, path);
        }
    }
}
