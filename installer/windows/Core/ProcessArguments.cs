using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;

namespace Exowatt.Phi.Setup
{
    public static class ProcessArguments
    {
        // CommandLineToArgvW / CRT quoting; no cmd.exe, shell concatenation or key arguments.
        public static string Join(IEnumerable<string> arguments) => string.Join(" ", arguments.Select(Quote));
        public static string Quote(string value)
        {
            if (value == null || value.IndexOf('\0') >= 0)
                throw new ArgumentException("Invalid process argument.");
            var text = new StringBuilder("\""); int slashes = 0;
            foreach (var c in value)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '\"') { text.Append('\\', slashes * 2 + 1).Append(c); slashes = 0; continue; }
                text.Append('\\', slashes).Append(c); slashes = 0;
            }
            return text.Append('\\', slashes * 2).Append('\"').ToString();
        }
    }
}
