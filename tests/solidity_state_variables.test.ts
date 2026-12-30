/** Solidity state variables: a contract lists each one it declares, and nothing a function, struct, event or wrapped function header holds. */
import { describe, expect, it } from 'vitest'

import { extractSolidity } from '../src/languages/solidity.js'
import { expectFast, LINE_50K } from './helpers/pathological_scan.js'

function vars(src: string): string[] {
  return extractSolidity(src, 'T.sol')
    .symbols.filter((s) => s.kind === 'variable')
    .map((s) => `${s.name} ${s.lineStart}-${s.lineEnd} ${s.parent}`)
}

describe('Solidity state variables', () => {
  it('lists mapping, constant, immutable, wrapped and initialised state variables', () => {
    // HAND-DERIVED: declaration forms from https://docs.soliditylang.org/en/latest/contracts.html#state-variables ; identifiers are invented.
    const src = [
      'contract Vault {',
      '    address payable public keeper;',
      '    mapping(address => mapping(address => uint256)) internal grants;',
      '    uint256 public constant CAP = 10_000;',
      '    address public immutable factory;',
      '    mapping(address => uint256)',
      '        public balances;',
      '    uint256[] private queue = [1, 2];',
      '    Ticket[3] tickets;',
      '    uint',
      '        public',
      '        wrapped;',
      '    uint total = compute(',
      '        1, 2);',
      '    constructor() {',
      '    }',
      '}',
    ].join('\n')
    expect(vars(src)).toEqual([
      'keeper 2-2 Vault',
      'grants 3-3 Vault',
      'CAP 4-4 Vault',
      'factory 5-5 Vault',
      'balances 6-7 Vault',
      'queue 8-8 Vault',
      'tickets 9-9 Vault',
      'wrapped 10-12 Vault',
      'total 13-14 Vault',
    ])
  })

  it('lists no local variable, struct member, event parameter, enum member or modifier-body line', () => {
    const src = [
      'contract Vault {',
      '    struct Ticket {',
      '        uint256 weight;',
      '        address owner;',
      '    }',
      '    enum Stage { Opened, Closed }',
      '    event Moved(address indexed from, uint256 amount);',
      '    modifier guarded() {',
      '        uint256 before = 1;',
      '        _;',
      '    }',
      '    function run(uint256 amount) public returns (uint256) {',
      '        uint256 local = amount;',
      '        address payable who = payable(msg.sender);',
      '        return local;',
      '    }',
      '}',
    ].join('\n')
    expect(vars(src)).toEqual([])
  })

  it('reads no variable from the lines of a function header wrapped over several lines', () => {
    const src = [
      'contract Vault {',
      '    function run(uint256 amount)',
      '        public',
      '        view',
      '        onlyOwner nonReentrant',
      '        returns (uint256 out)',
      '    {',
      '        return amount;',
      '    }',
      '    function walk(',
      '        uint256 first,',
      '        uint256 second',
      '    ) external payable override(Base) returns (uint256) {',
      '    }',
      '    using Math for uint256;',
      '    uint256 kept;',
      '}',
    ].join('\n')
    expect(vars(src)).toEqual(['kept 16-16 Vault'])
  })

  it('reads nothing at file level, from a comment or from a string', () => {
    const src = ['uint256 constant TOP = 1;', 'contract Vault {', '    // uint256 ghost;', '    /* address phantom; */', '    string label = "uint256 fake;";', '}'].join('\n')
    expect(vars(src)).toEqual(['label 5-5 Vault'])
  })

  it('scans hostile lines inside the shared pathological budget', () => {
    for (const line of ['contract A {\n' + 'uint '.repeat(LINE_50K / 5), 'contract A {\n' + 'mapping('.repeat(LINE_50K / 8), 'contract A {\n' + 'uint public '.repeat(LINE_50K / 12), 'contract A {\n' + 'uint[ '.repeat(LINE_50K / 6)]) {
      expectFast(() => extractSolidity(line, 'p.sol'), 'solidity-state-variables')
    }
  })
})
