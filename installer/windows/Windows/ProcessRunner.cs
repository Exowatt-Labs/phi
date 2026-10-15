using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
namespace Exowatt.Phi.Setup
{
    public sealed class ProcessResult
    {
        public int ExitCode;
        // May contain auth-token output: never log, serialize or include in exceptions.
        public string Output;
    }
    public static class ProcessRunner
    {
        public static async Task<ProcessResult> RunAsync(string executable, string[] arguments,
            string input, IDictionary<string, string> environment, int seconds, CancellationToken cancel)
        {
            cancel.ThrowIfCancellationRequested();
            var start = new ProcessStartInfo(executable, ProcessArguments.Join(arguments))
            {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
                RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            if (environment != null) foreach (var pair in environment)
                start.EnvironmentVariables[pair.Key] = pair.Value;
            var output = new StringBuilder(); var gate = new object();
            using (var process = new Process { StartInfo = start, EnableRaisingEvents = true })
            using (var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel))
            {
                var exited = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
                var outputEnded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var errorEnded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var timedOut = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                process.Exited += (_, __) => { try { exited.TrySetResult(process.ExitCode); } catch { } };
                process.OutputDataReceived += (_, e) =>
                {
                    if (e.Data == null) { outputEnded.TrySetResult(true); return; }
                    lock (gate)
                    {
                        var remaining = 128 * 1024 - output.Length;
                        if (remaining > 0) output.Append(e.Data, 0, Math.Min(e.Data.Length, remaining));
                        if (output.Length < 128 * 1024) output.AppendLine();
                    }
                };
                process.ErrorDataReceived += (_, e) => { if (e.Data == null) errorEnded.TrySetResult(true); };
                try
                {
                    if (!process.Start()) throw new SetupException("Could not start the Windows runtime.");
                    process.BeginOutputReadLine(); process.BeginErrorReadLine();
                    deadline.CancelAfter(TimeSpan.FromSeconds(seconds));
                    using (deadline.Token.Register(() =>
                    {
                        try { if (!process.HasExited) process.Kill(); } catch { }
                        timedOut.TrySetResult(true);
                    }))
                    {
                        Func<Task> sendInput = async () =>
                        {
                            if (input != null) await process.StandardInput.WriteAsync(input).ConfigureAwait(false);
                            process.StandardInput.Close();
                        };
                        var completed = Task.WhenAll(exited.Task, outputEnded.Task, errorEnded.Task, sendInput());
                        // A descendant can inherit a pipe after the parent exits. Bound pipe draining too.
                        if (await Task.WhenAny(completed, timedOut.Task).ConfigureAwait(false) != completed)
                        {
                            _ = completed.ContinueWith(t => { var ignored = t.Exception; },
                                CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
                            throw new OperationCanceledException(deadline.Token);
                        }
                        await completed.ConfigureAwait(false);
                        lock (gate) return new ProcessResult { ExitCode = exited.Task.Result, Output = output.ToString() };
                    }
                }
                catch (OperationCanceledException)
                {
                    if (cancel.IsCancellationRequested) throw;
                    throw new SetupException("The operation timed out. Reopen Phi Setup and retry; existing work is retained.");
                }
                catch (SetupException) { throw; }
                catch (Exception) when (deadline.IsCancellationRequested)
                {
                    if (cancel.IsCancellationRequested) throw new OperationCanceledException(cancel);
                    throw new SetupException("The operation timed out. Reopen Phi Setup and retry; existing work is retained.");
                }
                catch { throw new SetupException("Windows could not start this setup operation. Check required components and retry."); }
            }
        }
    }
}
