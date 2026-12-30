/** stripComments for triple-quoted strings: Python triple double and triple single quotes, and the Java text block. Expectations are HAND-DERIVED from the Python lexical rules (docs.python.org/3/reference/lexical_analysis.html, "String literals") and JEP 378 (openjdk.org/jeps/378), not from the implementation. */
import { describe, expect, it } from 'vitest'

import { stripComments } from '../src/pack.js'

const cases: Array<[string, string, string, string]> = [
  // [label, file, input, expected]
  ['Python: # inside a triple-double-quoted string stays, a comment after the closer goes', 'a.py', 'x = """a # b\nc # d\n"""  # real\ny = 1  # c2\n', 'x = """a # b\nc # d\n"""\ny = 1\n'],
  ["Python: # inside a triple-single-quoted string stays, a comment after the closer goes", 'a.py', "x = '''a # b\nc # d\n'''  # real\ny = 1  # c2\n", "x = '''a # b\nc # d\n'''\ny = 1\n"],
  ['Python: a triple string closed on its own line leaves a real comment removable', 'a.py', 'x = """a # b"""  # real\ny = 1  # c2\n', 'x = """a # b"""\ny = 1\n'],
  ['Python: a lone double quote inside a triple string does not close it', 'a.py', 'x = """say "hi" # keep\n# keep too\n"""  # real\n', 'x = """say "hi" # keep\n# keep too\n"""\n'],
  ['Python: a lone apostrophe inside a triple-double string does not open one', 'a.py', 'x = """don\'t # keep\n"""  # real\ny = 2  # c\n', 'x = """don\'t # keep\n"""\ny = 2\n'],
  ['Python: the line after a block that holds a docstring closer still loses its comment', 'a.py', 'def f():\n    """doc # keep\n    more # keep\n    """\n    return 1  # real\n', 'def f():\n    """doc # keep\n    more # keep\n    """\n    return 1\n'],
  ['Java: // inside a text block stays, a comment after the closer goes', 'A.java', 'String s = """\n  http://x // keep\n  """;  // real\nint z = 1; // c\n', 'String s = """\n  http://x // keep\n  """;\nint z = 1;\n'],
  ['Java: a block-comment opener inside a text block stays', 'A.java', 'String s = """\n  /* keep */\n  """;  /* real */\nint z = 1;\n', 'String s = """\n  /* keep */\n  """;  \nint z = 1;\n'],
  ['Python: a lone double quote on a triple string line does not end it', 'a.py', 'x = """say "hi # keep\n# keep too\n"""  # real\n', 'x = """say "hi # keep\n# keep too\n"""\n'],
  ['Python: a lone apostrophe on a triple-single string line does not end it', 'a.py', "x = '''it's # keep\n# keep too\n'''  # real\n", "x = '''it's # keep\n# keep too\n'''\n"],
  ['Java: a lone double quote inside a text block does not end it', 'A.java', 'String s = """\n  say "hi // keep\n  // keep too\n  """;  // real\nint z = 1;\n', 'String s = """\n  say "hi // keep\n  // keep too\n  """;\nint z = 1;\n'],
]

describe('pack --strip-comments triple-quoted strings', () => {
  it.each(cases)('%s', (_label, file, input, expected) => {
    expect(stripComments(input, file)).toBe(expected)
  })
})
