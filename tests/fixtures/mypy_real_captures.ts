// CAPTURE: literal output of `mypy m.py` and `mypy --pretty m.py` (mypy 2.4.1, compiled) over one scratch file with 4 protocol mismatches, 12 distinct reveal_type calls, 6 undefined names and 30 identical operator errors; the file holds no user paths.

export const CAPTURE_MYPY_PLAIN = `m.py:12: error: Argument 1 to "use" has incompatible type "Impl"; expected "P"  [arg-type]
m.py:12: note: Following member(s) of "Impl" have conflicts:
m.py:12: note:     Expected:
m.py:12: note:         def meth(self, x: int) -> str
m.py:12: note:     Got:
m.py:12: note:         def meth(self, x: str) -> str
m.py:13: error: Argument 1 to "use" has incompatible type "Impl"; expected "P"  [arg-type]
m.py:13: note: Following member(s) of "Impl" have conflicts:
m.py:13: note:     Expected:
m.py:13: note:         def meth(self, x: int) -> str
m.py:13: note:     Got:
m.py:13: note:         def meth(self, x: str) -> str
m.py:14: error: Argument 1 to "use" has incompatible type "Impl"; expected "P"  [arg-type]
m.py:14: note: Following member(s) of "Impl" have conflicts:
m.py:14: note:     Expected:
m.py:14: note:         def meth(self, x: int) -> str
m.py:14: note:     Got:
m.py:14: note:         def meth(self, x: str) -> str
m.py:15: error: Argument 1 to "use" has incompatible type "Impl"; expected "P"  [arg-type]
m.py:15: note: Following member(s) of "Impl" have conflicts:
m.py:15: note:     Expected:
m.py:15: note:         def meth(self, x: int) -> str
m.py:15: note:     Got:
m.py:15: note:         def meth(self, x: str) -> str
m.py:16: note: Revealed type is "Literal[1]?"
m.py:17: note: Revealed type is "Literal['a']?"
m.py:18: note: Revealed type is "list[int]"
m.py:19: note: Revealed type is "dict[int, str]"
m.py:20: note: Revealed type is "tuple[Literal[1]?, Literal['a']?]"
m.py:21: note: Revealed type is "float"
m.py:22: note: Revealed type is "None"
m.py:23: note: Revealed type is "Literal[b'x']?"
m.py:24: note: Revealed type is "set[int]"
m.py:25: note: Revealed type is "Overload(def (str | _collections_abc.Buffer | typing.SupportsInt | typing.SupportsIndex =) -> int, def (str | bytes | bytearray, base: typing.SupportsIndex) -> int)"
m.py:26: note: Revealed type is "def (typing.Sized) -> int"
m.py:27: note: Revealed type is "def () -> Literal[1]?"
m.py:28: error: Name "undefined_a" is not defined  [name-defined]
m.py:29: error: Name "undefined_b" is not defined  [name-defined]
m.py:30: error: Name "undefined_c" is not defined  [name-defined]
m.py:31: error: Name "undefined_d" is not defined  [name-defined]
m.py:32: error: Name "undefined_e" is not defined  [name-defined]
m.py:33: error: Name "undefined_f" is not defined  [name-defined]
m.py:34: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:35: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:36: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:37: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:38: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:39: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:40: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:41: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:42: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:43: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:44: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:45: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:46: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:47: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:48: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:49: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:50: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:51: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:52: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:53: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:54: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:55: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:56: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:57: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:58: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:59: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:60: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:61: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:62: error: Unsupported operand types for + ("int" and "str")  [operator]
m.py:63: error: Unsupported operand types for + ("int" and "str")  [operator]
Found 40 errors in 1 file (checked 1 source file)
`

export const CAPTURE_MYPY_PRETTY = `m.py:12: error: Argument 1 to "use" has incompatible type "Impl"; expected "P" 
[arg-type]
    use(Impl())
        ^~~~~~
m.py:12: note: Following member(s) of "Impl" have conflicts:
m.py:12: note:     Expected:
m.py:12: note:         def meth(self, x: int) -> str
m.py:12: note:     Got:
m.py:12: note:         def meth(self, x: str) -> str
m.py:13: error: Argument 1 to "use" has incompatible type "Impl"; expected "P" 
[arg-type]
    use(Impl())
        ^~~~~~
m.py:13: note: Following member(s) of "Impl" have conflicts:
m.py:13: note:     Expected:
m.py:13: note:         def meth(self, x: int) -> str
m.py:13: note:     Got:
m.py:13: note:         def meth(self, x: str) -> str
m.py:14: error: Argument 1 to "use" has incompatible type "Impl"; expected "P" 
[arg-type]
    use(Impl())
        ^~~~~~
m.py:14: note: Following member(s) of "Impl" have conflicts:
m.py:14: note:     Expected:
m.py:14: note:         def meth(self, x: int) -> str
m.py:14: note:     Got:
m.py:14: note:         def meth(self, x: str) -> str
m.py:15: error: Argument 1 to "use" has incompatible type "Impl"; expected "P" 
[arg-type]
    use(Impl())
        ^~~~~~
m.py:15: note: Following member(s) of "Impl" have conflicts:
m.py:15: note:     Expected:
m.py:15: note:         def meth(self, x: int) -> str
m.py:15: note:     Got:
m.py:15: note:         def meth(self, x: str) -> str
m.py:16: note: Revealed type is "Literal[1]?"
m.py:17: note: Revealed type is "Literal['a']?"
m.py:18: note: Revealed type is "list[int]"
m.py:19: note: Revealed type is "dict[int, str]"
m.py:20: note: Revealed type is "tuple[Literal[1]?, Literal['a']?]"
m.py:21: note: Revealed type is "float"
m.py:22: note: Revealed type is "None"
m.py:23: note: Revealed type is "Literal[b'x']?"
m.py:24: note: Revealed type is "set[int]"
m.py:25: note: Revealed type is "Overload(def (str | _collections_abc.Buffer | typing.SupportsInt | typing.SupportsIndex =) -> int, def (str | bytes | bytearray, base: typing.SupportsIndex) -> int)"
m.py:26: note: Revealed type is "def (typing.Sized) -> int"
m.py:27: note: Revealed type is "def () -> Literal[1]?"
m.py:28: error: Name "undefined_a" is not defined  [name-defined]
    print(undefined_a)
          ^~~~~~~~~~~
m.py:29: error: Name "undefined_b" is not defined  [name-defined]
    print(undefined_b)
          ^~~~~~~~~~~
m.py:30: error: Name "undefined_c" is not defined  [name-defined]
    print(undefined_c)
          ^~~~~~~~~~~
m.py:31: error: Name "undefined_d" is not defined  [name-defined]
    print(undefined_d)
          ^~~~~~~~~~~
m.py:32: error: Name "undefined_e" is not defined  [name-defined]
    print(undefined_e)
          ^~~~~~~~~~~
m.py:33: error: Name "undefined_f" is not defined  [name-defined]
    print(undefined_f)
          ^~~~~~~~~~~
m.py:34: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:35: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:36: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:37: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:38: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:39: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:40: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:41: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:42: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:43: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:44: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:45: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:46: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:47: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:48: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:49: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:50: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:51: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:52: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:53: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:54: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:55: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:56: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:57: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:58: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:59: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:60: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:61: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:62: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
m.py:63: error: Unsupported operand types for + ("int" and "str")  [operator]
    z = 1 + "a"
            ^~~
Found 40 errors in 1 file (checked 1 source file)
`
