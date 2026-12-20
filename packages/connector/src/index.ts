// @vibase/connector (CHN1066 D4): the kit a connector is written with. Its runtime imports nothing from `@vibase/api` or any other package.
export { claimsIntersect, matchesClaim, routeEvent } from './claims.js'
export { defineConnector, defineProvider } from './define.js'
export { createFakeHost } from './fake-host.js'
export { base64Decode, base64Encode, hexDecode, hexEncode, hmac, timingSafeEqual } from './helpers.js'
export type { FakeConnection, FakeHost, FakeHostOptions, FakeHostRecord } from './fake-host.js'
export { ConnectorHostError } from './host-error.js'
export { CAPABILITIES, CONNECTOR_CHANNELS, CONTRACT_VERSION, INTEGRATION_NAME_PATTERN } from './types.js'
export type {
  Capability,
  CapturedAttachment,
  CapturedMessage,
  CapturedParticipant,
  CaptureResult,
  Claim,
  ConnectAnswer,
  ConnectableConfig,
  ConnectableDeclaration,
  ConnectInput,
  ConnectionStatus,
  ConnectorChannel,
  ConnectorConfig,
  ConnectorDeclaration,
  ConnectorHost,
  ConnectorHostErrorCode,
  ConnectorTick,
  FormAnswer,
  DisconnectedConnection,
  HostConnection,
  InboundBody,
  InboundDataVerify,
  InboundEventId,
  InboundMap,
  InboundPreset,
  InboundVerifyCallback,
  InboundVerifyInput,
  IngressRefusal,
  IsIntegrationName,
  NormalizedSubmission,
  IngressResult,
  InjectInput,
  OutboundPost,
  PresetConfig,
  PresetDeclaration,
  ProviderConfig,
  ProviderDeclaration,
  ProviderEvent,
  ReconcileOutcome,
  SendInput,
  SendOutcome,
  SettingDefinition,
  WorkflowBinding,
  WorkflowClass,
} from './types.js'
