using System;
using Exowatt.Phi.Setup;
using Xunit;
public class ArgumentTests
{
    [Theory]
    [InlineData("", "\"\"")]
    [InlineData("a b", "\"a b\"")]
    [InlineData("x\"y", "\"x\\\"y\"")]
    [InlineData("C:\\end\\", "\"C:\\end\\\\\"")]
    public void Native_arguments_preserve_spaces_quotes_and_trailing_backslashes(string input, string expected)
        => Assert.Equal(expected, ProcessArguments.Quote(input));
    [Fact] public void Nulls_are_refused() => Assert.Throws<ArgumentException>(() => ProcessArguments.Quote("x\0y"));
}
