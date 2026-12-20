import type { PresetDeclaration } from '@vibase/connector'
import tally from './index.js'

// [[API1099]] D34: the declaration is a PresetDeclaration (no connect, channels or capabilities), so it compiles against `PresetConfig`.
export const asPreset: PresetDeclaration = tally
// @ts-expect-error a preset-only declaration has no connect handler
export const noConnect: () => unknown = tally.connect
