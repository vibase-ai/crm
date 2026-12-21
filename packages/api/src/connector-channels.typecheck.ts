// Type-level test (CHN1066 1066.37): the kit's channel type and `@vibase/api`'s connector channel list are the same type, both directions.
import type { ConnectorChannel } from '@vibase/connector'
import type { CHANNELS, CONNECTOR_CHANNELS } from './vocabularies.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
export const same: Equals<ConnectorChannel, (typeof CONNECTOR_CHANNELS)[number]> = true

// CHN1101 group 5 (D3): calendar is a connector channel and not a message channel.
import type { ChannelName } from './channels/port.js'
export const calendarIsAConnectorChannel: ConnectorChannel = 'calendar'
// @ts-expect-error calendar is not a message channel
export const notAChannelName: ChannelName = 'calendar'
// @ts-expect-error nor a value of the messages.channel vocabulary
export const notInTheVocabulary: (typeof CHANNELS)[number] = 'calendar'

// CHN1070 group 2 (1069.18): the kit's declaration assigns to `@vibase/api`'s structural `InstalledConnector`, with its `handle`, `receives` and its provider's `ingress` members, and a declaration the kit
// would refuse (a connector id that is not a string) does not.
import type { ConnectorDeclaration } from '@vibase/connector'
import type { InstalledConnector } from './connections/installed.js'

export const declarationIsInstalled = (c: ConnectorDeclaration): InstalledConnector => c
export const noDeclaration = (): InstalledConnector =>
  // @ts-expect-error a plain object is not a declaration: its connect answers nothing the host understands
  ({ id: 1, provider: { id: 'p' }, channels: ['email'], capabilities: ['capture'], connect: () => undefined })

// API1093 group 1 (D33): the kit's `FormAnswer` and core's are mutually assignable, and equal. The equality sits here, on the core side, so the kit stays import-free of core (its `boundary.test.ts`): a change to either breaks this file.
import type { FormAnswer as KitFormAnswer, PresetDeclaration } from '@vibase/connector'
import type { FormAnswer as CoreFormAnswer } from './forms/map-submission.js'

export const formAnswerEqual: Equals<KitFormAnswer, CoreFormAnswer> = true
export const kitToCore = (a: KitFormAnswer): CoreFormAnswer => a
export const coreToKit = (a: CoreFormAnswer): KitFormAnswer => a
// @ts-expect-error a value that is not a string or a list of strings is no answer in either type
export const notAnAnswer: KitFormAnswer = { name: 'q', value: 1 }
// a connector that only contributes presets is an installed connector with no channel, capability or connect
export const presetOnlyIsInstalled = (c: PresetDeclaration): InstalledConnector => c
