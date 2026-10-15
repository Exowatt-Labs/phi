using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
namespace Exowatt.Phi.Setup
{
    public static class InteractiveUser
    {
        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool WTSQuerySessionInformation(IntPtr server, int session,
            int info, out IntPtr value, out int bytes);
        [DllImport("wtsapi32.dll")] private static extern void WTSFreeMemory(IntPtr value);
        private static string Query(int session, int info)
        {
            IntPtr value; int bytes;
            if (!WTSQuerySessionInformation(IntPtr.Zero, session, info, out value, out bytes))
                throw new SetupException("Open Phi Setup from Start in your own Windows desktop session.");
            try { return Marshal.PtrToStringUni(value) ?? ""; }
            finally { WTSFreeMemory(value); }
        }
        public static void RequireOwner()
        {
            var current = WindowsIdentity.GetCurrent(); var session = Process.GetCurrentProcess().SessionId;
            if (current.IsSystem || session == 0)
                throw new SetupException("Sign in to Windows and open Phi Setup from Start.");
            var user = Query(session, 5); var domain = Query(session, 7);
            if (string.IsNullOrWhiteSpace(user)) throw new SetupException("No Windows desktop owner was found.");
            var account = string.IsNullOrEmpty(domain) ? new NTAccount(user) : new NTAccount(domain, user);
            var owner = (SecurityIdentifier)account.Translate(typeof(SecurityIdentifier));
            if (!owner.Equals(current.User))
                throw new SetupException("Open Phi Setup as the owner of this Windows desktop, rather than another administrator.");
        }
    }
}
