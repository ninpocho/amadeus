import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { resolveAppPaths } from '../src/config.js';

const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
  $request = ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd())
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class AmadeusCredentials {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Credential {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ReadCredential(string target, uint type, uint flags, out IntPtr result);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool WriteCredential(ref Credential credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredFree", ExactSpelling = true)]
    private static extern void FreeCredential(IntPtr credential);

    private const uint Generic = 1;
    private const uint LocalMachine = 2;
    private const int NotFound = 1168;

    public static string Read(string target) {
        IntPtr handle;
        if (!ReadCredential(target, Generic, 0, out handle)) {
            int error = Marshal.GetLastWin32Error();
            if (error == NotFound) return null;
            throw new Win32Exception(error);
        }
        try {
            Credential credential = (Credential)Marshal.PtrToStructure(handle, typeof(Credential));
            if (credential.CredentialBlobSize == 0 || credential.CredentialBlob == IntPtr.Zero) {
                return string.Empty;
            }
            byte[] bytes = new byte[credential.CredentialBlobSize];
            try {
                Marshal.Copy(credential.CredentialBlob, bytes, 0, bytes.Length);
                return Encoding.UTF8.GetString(bytes);
            } finally {
                Array.Clear(bytes, 0, bytes.Length);
            }
        } finally {
            FreeCredential(handle);
        }
    }

    public static void Write(string target, string password) {
        byte[] bytes = Encoding.UTF8.GetBytes(password);
        IntPtr blob = IntPtr.Zero;
        try {
            blob = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, blob, bytes.Length);
            Credential credential = new Credential {
                Type = Generic,
                TargetName = target,
                CredentialBlobSize = (uint)bytes.Length,
                CredentialBlob = blob,
                Persist = LocalMachine,
                UserName = "SnowLuma"
            };
            if (!WriteCredential(ref credential, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
        } finally {
            if (blob != IntPtr.Zero) {
                for (int offset = 0; offset < bytes.Length; offset++) Marshal.WriteByte(blob, offset, 0);
                Marshal.FreeHGlobal(blob);
            }
            Array.Clear(bytes, 0, bytes.Length);
        }
    }
}
'@
  if ($request.operation -eq 'write') {
    [AmadeusCredentials]::Write($request.target, $request.password)
    [Console]::Out.Write('null')
  } else {
    $password = [AmadeusCredentials]::Read($request.target)
    if ($null -eq $password) {
      [Console]::Out.Write('null')
    } else {
      [Console]::Out.Write((ConvertTo-Json -InputObject $password -Compress))
    }
  }
} catch {
  exit 1
}
`;

type Operation = {operation: 'read'} | {operation: 'write'; password: string};

async function credentials(origin: string, operation: Operation): Promise<string | undefined> {
  if (process.platform !== 'win32') throw new Error('Windows 凭据管理器不可用');
  const {stateDir} = resolveAppPaths();
  const suffix = createHash('sha256').update(path.resolve(stateDir).toLowerCase())
    .update('\0').update(new URL(origin).origin).digest('hex');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');

  return new Promise((resolve, reject) => {
    const failure = () => reject(new Error('Windows 凭据管理器操作失败'));
    const child = execFile(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {windowsHide: true, timeout: 20_000, maxBuffer: 16_384}, (error, stdout) => {
        if (error) return failure();
        try {
          const value: unknown = JSON.parse(stdout);
          if (value === null) resolve(undefined);
          else if (operation.operation === 'read' && typeof value === 'string') resolve(value);
          else failure();
        } catch {
          failure();
        }
      });
    child.stdin?.on('error', failure);
    child.stdin?.end(JSON.stringify({...operation, target: 'Amadeus/SnowLuma/' + suffix}));
  });
}

export function readSnowLumaPassword(origin: string): Promise<string | undefined> {
  return credentials(origin, {operation: 'read'});
}

export async function saveSnowLumaPassword(origin: string, password: string): Promise<void> {
  await credentials(origin, {operation: 'write', password});
}
