# Sends label code (ZPL) straight to a label printer, past the Windows driver. Used by host.ps1.
if (-not ('NshRawPrint' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class NshRawPrint {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public class DOCINFO { public string pDocName; public string pOutputFile; public string pDataType; }
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool OpenPrinter(string n, out IntPtr h, IntPtr d);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool ClosePrinter(IntPtr h);
    [DllImport("winspool.drv", CharSet = CharSet.Unicode, SetLastError = true)] static extern int StartDocPrinter(IntPtr h, int level, [In] DOCINFO d);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool EndDocPrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool StartPagePrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool EndPagePrinter(IntPtr h);
    [DllImport("winspool.drv", SetLastError = true)] static extern bool WritePrinter(IntPtr h, byte[] b, int n, out int w);
    static void Ok(bool ok) { if (!ok) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }
    public static int Send(string printer, string title, byte[] data) {
        IntPtr h; int job; Ok(OpenPrinter(printer, out h, IntPtr.Zero));
        try {
            job = StartDocPrinter(h, 1, new DOCINFO { pDocName = title, pDataType = "RAW" }); Ok(job != 0);
            try { Ok(StartPagePrinter(h)); int w; Ok(WritePrinter(h, data, data.Length, out w)); Ok(w == data.Length); Ok(EndPagePrinter(h)); }
            finally { EndDocPrinter(h); }
        } finally { ClosePrinter(h); }
        return job;
    }
}
'@
}
