// Child entry for tests/remove_tree.test.ts. `hold` sits in its working folder until a line arrives on stdin; `remove <dir>` removes the folder with removeTree and prints when it is done.
import { removeTree } from './remove_tree.js'

const [mode, dir] = process.argv.slice(2)
if (mode === 'hold') {
  process.stdout.write('held\n')
  process.stdin.once('data', () => process.exit(0))
} else if (mode === 'remove' && dir !== undefined) {
  process.stdout.write('start\n')
  removeTree(dir)
  process.stdout.write('removed\n')
}
