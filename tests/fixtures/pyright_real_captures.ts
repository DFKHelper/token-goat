// CAPTURE: literal stdout of `pyright p.py` (pyright 1.1.399 via the pyright PyPI wrapper) over a scratch file of four protocol mismatches, four argument-type errors, an undefined name and an assignment error; the temp path is rewritten to /home/u/proj/p.py and the wrapper update notice is cut.

export const CAPTURE_PYRIGHT_MULTILINE = `/home/u/proj/p.py
  /home/u/proj/p.py:19:5 - error: Argument of type "Impl" cannot be assigned to parameter "p" of type "P" in function "use"
  \u00a0\u00a0"Impl" is incompatible with protocol "P"
  \u00a0\u00a0\u00a0\u00a0"meth" is an incompatible type
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Type "(x: str) -> str" is not assignable to type "(x: int) -> str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Parameter 1: type "int" is incompatible with type "str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0"int" is not assignable to "str" (reportArgumentType)
  /home/u/proj/p.py:20:5 - error: Argument of type "Impl" cannot be assigned to parameter "p" of type "P" in function "use"
  \u00a0\u00a0"Impl" is incompatible with protocol "P"
  \u00a0\u00a0\u00a0\u00a0"meth" is an incompatible type
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Type "(x: str) -> str" is not assignable to type "(x: int) -> str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Parameter 1: type "int" is incompatible with type "str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0"int" is not assignable to "str" (reportArgumentType)
  /home/u/proj/p.py:21:5 - error: Argument of type "Impl" cannot be assigned to parameter "p" of type "P" in function "use"
  \u00a0\u00a0"Impl" is incompatible with protocol "P"
  \u00a0\u00a0\u00a0\u00a0"meth" is an incompatible type
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Type "(x: str) -> str" is not assignable to type "(x: int) -> str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Parameter 1: type "int" is incompatible with type "str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0"int" is not assignable to "str" (reportArgumentType)
  /home/u/proj/p.py:22:5 - error: Argument of type "Impl" cannot be assigned to parameter "p" of type "P" in function "use"
  \u00a0\u00a0"Impl" is incompatible with protocol "P"
  \u00a0\u00a0\u00a0\u00a0"meth" is an incompatible type
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Type "(x: str) -> str" is not assignable to type "(x: int) -> str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0Parameter 1: type "int" is incompatible with type "str"
  \u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0\u00a0"int" is not assignable to "str" (reportArgumentType)
  /home/u/proj/p.py:23:11 - error: Argument of type "dict[str, str]" cannot be assigned to parameter "a" of type "dict[str, int]" in function "two"
  \u00a0\u00a0"Literal['x']" is not assignable to "int" (reportArgumentType)
  /home/u/proj/p.py:23:18 - error: Argument of type "list[str]" cannot be assigned to parameter "b" of type "list[int]" in function "two"
  \u00a0\u00a0"Literal['b']" is not assignable to "int" (reportArgumentType)
  /home/u/proj/p.py:24:11 - error: Argument of type "dict[str, str]" cannot be assigned to parameter "a" of type "dict[str, int]" in function "two"
  \u00a0\u00a0"Literal['y']" is not assignable to "int" (reportArgumentType)
  /home/u/proj/p.py:24:18 - error: Argument of type "list[str]" cannot be assigned to parameter "b" of type "list[int]" in function "two"
  \u00a0\u00a0"Literal['d']" is not assignable to "int" (reportArgumentType)
  /home/u/proj/p.py:25:7 - error: "undefined_name" is not defined (reportUndefinedVariable)
  /home/u/proj/p.py:26:10 - error: Type "Literal['s']" is not assignable to declared type "int"
  \u00a0\u00a0"Literal['s']" is not assignable to "int" (reportAssignmentType)
10 errors, 0 warnings, 0 informations 
`
