using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

internal static class UpdateHelper
{
    private static string Read(string path) => File.Exists(path) ? File.ReadAllText(path, Encoding.UTF8).Trim() : "";
    private static void Write(string path, string value) => File.WriteAllText(path, value, new UTF8Encoding(false));

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 1 && args[0] == "--recover") return Recover();
            if (args.Length != 4 || args[0] != "--switch") return 2;
            return Switch(args[1], args[2], args[3]);
        }
        catch (Exception error) { Console.Error.WriteLine(error); return 1; }
    }

    private static int Switch(string work, string oldPidText, string expectedVersion)
    {
        string root = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd(Path.DirectorySeparatorChar);
        string transaction = Path.GetFullPath(work).TrimEnd(Path.DirectorySeparatorChar);
        string prefix = root + ".update-";
        if (!transaction.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || !Directory.Exists(transaction)) return 3;
        string id = transaction.Substring(prefix.Length);
        if (id.Length != 32) return 3;
        string next = Path.Combine(transaction, "next"), backup = Path.Combine(transaction, "backup");
        if (!Directory.Exists(next) || Directory.Exists(backup)) return 4;
        int oldPid;
        if (!Int32.TryParse(oldPidText, out oldPid)) return 5;
        if (!File.Exists(Path.Combine(transaction, "armed")) || !File.Exists(Path.Combine(transaction, "commit"))) return 6;
        string manifest = Path.Combine(next, "resources", "profer-stage.json");
        if (!File.Exists(manifest) || !File.ReadAllText(manifest).Contains("\"version\":\"" + expectedVersion + "\"")) return 7;
        string state = Path.Combine(transaction, "state");
        Write(state, "prepared");
        if (!WaitForExit(oldPid, 30 * 60 * 1000)) return 8;
        Write(state, "moving-old");
        Directory.Move(root, backup);
        Write(state, "old-moved");
        try
        {
            Write(state, "moving-new");
            Directory.Move(next, root);
            Write(state, "new-moved");
            string ready = Path.Combine(transaction, "ready");
            var start = new ProcessStartInfo(Path.Combine(root, "Profer.exe"), "--updated") { WorkingDirectory = root, UseShellExecute = false };
            start.EnvironmentVariables["PROFER_UPDATE_READY_FILE"] = ready;
            start.EnvironmentVariables["PROFER_UPDATE_TRANSACTION"] = id;
            Process launched = Process.Start(start);
            if (launched == null) throw new InvalidOperationException("新版启动失败");
            bool success = WaitForReady(ready, launched.Id, 120 * 1000);
            if (!success)
            {
                try { launched.Kill(); launched.WaitForExit(10000); } catch { }
                launched.Dispose();
                Rollback(root, backup, transaction, state);
                return 9;
            }
            launched.Dispose();
            Write(state, "committed");
            return 0;
        }
        catch { Rollback(root, backup, transaction, state); throw; }
    }

    private static bool WaitForExit(int pid, int timeoutMs)
    {
        try { using (Process process = Process.GetProcessById(pid)) return process.WaitForExit(timeoutMs); }
        catch (ArgumentException) { return true; }
    }

    private static bool WaitForReady(string ready, int pid, int timeoutMs)
    {
        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < timeoutMs)
        {
            if (File.Exists(ready)) return Read(ready) == pid.ToString();
            try { using (Process process = Process.GetProcessById(pid)) if (process.HasExited) return false; }
            catch (ArgumentException) { return false; }
            Thread.Sleep(100);
        }
        return false;
    }

    private static void Rollback(string root, string backup, string transaction, string state)
    {
        Write(state, "rolling-back");
        string failed = Path.Combine(transaction, "failed");
        if (Directory.Exists(root)) Directory.Move(root, failed);
        if (Directory.Exists(backup)) Directory.Move(backup, root);
        Write(state, Directory.Exists(root) ? "rolled-back" : "recovery-required");
        if (Directory.Exists(root))
        {
            try { Process.Start(new ProcessStartInfo(Path.Combine(root, "Profer.exe"), "") { WorkingDirectory = root, UseShellExecute = false }); } catch { }
        }
    }

    private static int Recover()
    {
        string helperDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
        string root = Directory.GetParent(helperDir).FullName;
        string parent = Directory.GetParent(root).FullName;
        string pattern = Path.GetFileName(root) + ".update-*";
        bool failed = false;
        foreach (string transaction in Directory.GetDirectories(parent, pattern))
        {
            string state = Path.Combine(transaction, "state"), backup = Path.Combine(transaction, "backup");
            string current = Read(state);
            try
            {
                if ((current == "moving-old" || current == "old-moved" || current == "moving-new") && !Directory.Exists(root) && Directory.Exists(backup)) Directory.Move(backup, root);
                else if (current == "new-moved" || current == "rolling-back") Rollback(root, backup, transaction, state);
                if (!Directory.Exists(root)) failed = true;
            }
            catch { failed = true; }
        }
        return failed ? 10 : 0;
    }
}
