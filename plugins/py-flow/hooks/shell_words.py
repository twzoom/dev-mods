"""Split a shell command into its simple commands, for the PreToolUse hooks. Best effort."""

import re
from pathlib import PurePath

# Words that run what follows them as a program; their own -flags are skipped too.
WRAPPERS = {
    "&",  # PowerShell call operator
    "!",
    "command",
    "env",
    "exec",
    "nohup",
    "start-process",
    "sudo",
    "time",
    "timeout",
    "xargs",
    # Shell keywords with a command behind them.
    "do",
    "elif",
    "else",
    "if",
    "then",
    "until",
    "while",
}
WRAPPER_VALUES = {
    "xargs": {"-n", "-P", "-I", "-L", "-s", "-d", "--max-args", "--max-procs"},
    "sudo": {"-u", "-g", "-h", "--user", "--group", "--host"},
    "env": {"-u", "-C", "--unset", "--chdir"},
    "time": {"-f", "-o", "--format", "--output"},
    "timeout": {"-k", "-s", "--kill-after", "--signal"},
}
# Shells whose command-string argument is checked too.
SHELLS = {"bash", "sh", "zsh", "powershell", "pwsh", "cmd"}
SHELL_COMMAND_FLAGS = {"-c", "-command", "/c", "/k"}
HEREDOC = re.compile(r"""<<(-?)[ \t]*(['"]?)([\w.-]+)\2""")
SINGLE = re.compile(r"'[^']*'")
ESCAPED = " \"';|&`"
SEPARATORS = "<>;&|\n(){}"


class _Scanner:
    """Walk the command once; `$(...)` and backticks add their own commands to `parts`."""

    def __init__(self, text: str) -> None:
        self.text = text
        self.pos = 0
        self.parts: list[list[str]] = []
        self.simple = True

    def commands(self, close: str = "") -> bool:
        """Read commands up to `close`; return whether it was found."""
        part: list[str] = []
        self.parts.append(part)
        word = ""
        depth = 0
        docs: list[tuple[str, bool]] = []
        while self.pos < len(self.text):
            char = self.text[self.pos]
            if char == close and not depth:
                self.pos += 1
                if word:
                    part.append(word)
                return True
            if char not in SEPARATORS and char not in " \t\r":
                word += self.piece()
                continue
            # The 2 of `2>file` is no argument.
            if word and not (char in "<>" and word.isdigit()):
                part.append(word)
            word = ""
            if char in SEPARATORS:
                self.simple = False
                depth += {"(": 1, ")": -1}.get(char, 0) if close == ")" else 0
                part = []
                self.parts.append(part)
                docs += self.redirect()
            self.pos += 1
            if char == "\n":
                self.skip_docs(docs)
                docs = []
        if word:
            part.append(word)
        return not close

    def redirect(self) -> list[tuple[str, bool]]:
        """Go to the last character of a `<<<` or a heredoc's marker, which is returned."""
        if self.text.startswith("<<<", self.pos):
            self.pos += 2
        elif doc := HEREDOC.match(self.text, self.pos):
            self.pos = doc.end() - 1
            return [(doc[3], bool(doc[1]))]
        return []

    def piece(self) -> str:
        """Read one character, quoted string or substitution of a word."""
        start = self.pos
        char = self.text[start]
        if char == "\\" and self.text[start + 1 : start + 2] in tuple(ESCAPED):
            self.pos += 2
        elif char == "'" and (quote := SINGLE.match(self.text, start)):
            self.pos = quote.end()
            return quote[0][1:-1]
        elif char == '"' and self.quoted():
            return self.text[start + 1 : self.pos - 1]
        elif not self.substitution():
            self.simple = self.simple and char not in "'\""
            self.pos += 1
        return self.text[start : self.pos]

    def quoted(self) -> bool:
        """Read a double-quoted string; without its end, read nothing."""
        start, parts, simple = self.pos, len(self.parts), self.simple
        self.pos += 1
        while self.pos < len(self.text):
            char = self.text[self.pos]
            if char == '"':
                self.pos += 1
                return True
            if char == "\\":
                self.pos += 2
            elif not self.substitution():
                self.pos += 1
        self.pos, self.simple = start, simple
        del self.parts[parts:]
        return False

    def substitution(self) -> bool:
        """Read `$(...)` or a pair of backticks; return whether there was one."""
        if self.text.startswith("$(", self.pos):
            size, close = 2, ")"
        elif self.text[self.pos] == "`":
            size, close = 1, "`"
        else:
            return False
        self.simple = False
        self.pos += size
        self.commands(close)
        return True

    def skip_docs(self, docs: list[tuple[str, bool]]) -> None:
        """Skip the heredoc bodies that begin here."""
        for marker, indent in docs:
            while self.pos < len(self.text):
                end = self.text.find("\n", self.pos)
                end = len(self.text) if end < 0 else end
                line = self.text[self.pos : end].removesuffix("\r")
                self.pos = min(end + 1, len(self.text))
                if (line.lstrip("\t") if indent else line) == marker:
                    break


def segments(command: str) -> tuple[list[list[str]], bool]:
    """Return the words of each simple command, and whether there is only one plain command."""
    scanner = _Scanner(command)
    scanner.commands()
    return scanner.parts, scanner.simple


def program(token: str) -> str:
    """Normalize a program token: drop any directory and a trailing .exe (Windows)."""
    name = PurePath(token.replace("\\", "/")).name.lower()
    return name.removesuffix(".exe")


def strip_prefixes(tokens: list[str]) -> list[str]:
    """Drop leading VAR=value assignments, wrappers and what belongs to a wrapper."""
    i = 0
    wrapper = ""
    while i < len(tokens):
        token = tokens[i]
        if program(token) in WRAPPERS:
            wrapper = program(token)
        elif token in WRAPPER_VALUES.get(wrapper, ()):
            i += 1
        elif wrapper == "timeout" and re.fullmatch(r"[\d.]+[smhd]?", token):
            pass
        elif not (token.startswith("-") and wrapper) and "=" not in token:
            break
        i += 1
    return tokens[i:]


def nested(tokens: list[str]) -> str | None:
    """Return the command string a shell is asked to run, as in `bash -c '...'`."""
    if program(tokens[0]) not in SHELLS:
        return None
    for i, token in enumerate(tokens[1:], start=1):
        if token.lower() in SHELL_COMMAND_FLAGS or re.fullmatch("-[a-z]*c", token):
            return " ".join(tokens[i + 1 :])
    return None
