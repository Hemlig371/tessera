param([string]$Action, [string]$Target)
$ErrorActionPreference = 'Stop'
if ($Action -in @('trust', 'untrust')) {
    $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($Target)
    $store = [System.Security.Cryptography.X509Certificates.X509Store]::new('Root', 'CurrentUser')
    $store.Open('ReadWrite')
    try {
        if ($Action -eq 'trust') { $store.Add($certificate) }
        else { $store.Remove($certificate) }
    } finally { $store.Dispose(); $certificate.Dispose() }
    exit
}
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FixtureVault {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Credential {
        public uint Flags, Type;
        public string Target, Comment;
        public long LastWritten;
        public uint BlobSize;
        public IntPtr Blob;
        public uint Persist, AttributeCount;
        public IntPtr Attributes;
        public string Alias, User;
    }
    [DllImport("Advapi32", EntryPoint="CredWriteW", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool Write(ref Credential value, uint flags);
    [DllImport("Advapi32", EntryPoint="CredDeleteW", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool Delete(string target, uint type, uint flags);
    public static void Store(string target, string text) {
        byte[] bytes = System.Text.Encoding.UTF8.GetBytes(text);
        GCHandle pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
        try {
            var value = new Credential { Type=1, Target=target, BlobSize=(uint)bytes.Length,
              Blob=pin.AddrOfPinnedObject(), Persist=2, User="Tessera" };
            if (!Write(ref value, 0)) throw new System.ComponentModel.Win32Exception();
        } finally { pin.Free(); Array.Clear(bytes,0,bytes.Length); }
    }
    public static void Remove(string target) {
        if (!Delete(target,1,0)) throw new System.ComponentModel.Win32Exception();
    }
}
'@
if ($Action -eq 'store') { [FixtureVault]::Store($Target, [Console]::In.ReadToEnd()) }
elseif ($Action -eq 'remove') { [FixtureVault]::Remove($Target) }
else { throw 'Unknown fixture action' }
