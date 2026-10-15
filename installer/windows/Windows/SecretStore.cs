using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
namespace Exowatt.Phi.Setup
{
    public static class SecretStore
    {
        private const string Target = "Exowatt/Phi/LiteLLM";
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct Credential
        {
            public uint Flags, Type; public string TargetName, Comment; public long LastWritten;
            public uint CredentialBlobSize; public IntPtr CredentialBlob;
            public uint Persist, AttributeCount; public IntPtr Attributes;
            public string TargetAlias, UserName;
        }
        [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Write(ref Credential credential, uint flags);
        [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Read(string target, uint type, uint flags, out IntPtr result);
        [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool Delete(string target, uint type, uint flags);
        [DllImport("advapi32.dll")] private static extern void CredFree(IntPtr value);
        private static void RequireUser()
        {
            if (WindowsIdentity.GetCurrent().IsSystem)
                throw new SetupException("Open Phi Setup as your Windows user. MDM does not configure a SYSTEM key.");
        }
        public static void Save(string key)
        {
            RequireUser(); GatewayClient.ValidateKey(key);
            var blob = Marshal.StringToCoTaskMemUni(key);
            try
            {
                var c = new Credential { Type = 1, TargetName = Target,
                    Comment = "Phi LiteLLM connection for this Windows user",
                    CredentialBlob = blob, CredentialBlobSize = checked((uint)(key.Length * 2)),
                    Persist = 2, UserName = WindowsIdentity.GetCurrent().Name };
                if (!Write(ref c, 0)) throw new SetupException("Windows could not save your connection securely. Retry as your normal Windows user.");
            }
            finally { Marshal.ZeroFreeCoTaskMemUnicode(blob); }
        }
        public static string Get()
        {
            RequireUser(); IntPtr pointer;
            if (!Read(Target, 1, 0, out pointer))
            {
                if (Marshal.GetLastWin32Error() == 1168) return null;
                throw new SetupException("Windows could not read your saved connection. Reopen Phi Setup.");
            }
            try
            {
                var c = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
                if (c.CredentialBlobSize == 0 || c.CredentialBlobSize > 2048 || c.CredentialBlobSize % 2 != 0)
                    throw new SetupException("The saved Phi connection is invalid. Reconnect in Phi Setup.");
                return Marshal.PtrToStringUni(c.CredentialBlob, (int)c.CredentialBlobSize / 2);
            }
            finally
            {
                var c = (Credential)Marshal.PtrToStructure(pointer, typeof(Credential));
                if (c.CredentialBlob != IntPtr.Zero && c.CredentialBlobSize <= 2048)
                    Marshal.Copy(new byte[(int)c.CredentialBlobSize], 0, c.CredentialBlob, (int)c.CredentialBlobSize);
                CredFree(pointer);
            }
        }
        public static void Forget()
        {
            RequireUser();
            if (!Delete(Target, 1, 0) && Marshal.GetLastWin32Error() != 1168)
                throw new SetupException("Windows could not remove the Phi connection. Use Windows Credential Manager.");
        }
    }
}
