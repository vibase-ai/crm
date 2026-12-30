// The control store's connector-settings port and the refusal its operations raise ([[CHN737]] D7-D11, [[API1146]], [[API1147]]). The settings themselves are the `connector_settings.*` operations
// (`settings-operations.ts`); this file names no control handle: the composition hands the operations a port over the control store. No answer, refusal, log line or audit row holds a secret's plaintext or sealed text.
import { ApiError, type ErrorStatus } from '../errors.js'

/** A setting as it is stored: a secret's `value` is its sealed text. */
export interface ConnectorSettingValue {
  name: string
  value: string
  secret: boolean
  keyVersion: number | null
}
export interface ConnectorSettingRow extends ConnectorSettingValue {
  updatedAt: string
  updatedBy: string
}
export interface ConnectorSettingsDeletion {
  connector: string
  /** The owner's user id: the audit actor. */
  actorId: string
  auditId: string
  now: string
}
export interface ConnectorSettingsChange extends ConnectorSettingsDeletion {
  set: readonly ConnectorSettingValue[]
  clear: readonly string[]
}
/** The control store's connector methods ([[CHN737]] D11): each write is one batch with its audit row. */
export interface ConnectorSettingsPort {
  read(connector: string): Promise<ConnectorSettingRow[]>
  apply(change: ConnectorSettingsChange): Promise<void>
  delete(deletion: ConnectorSettingsDeletion): Promise<void>
}
export interface ConnectorSettingsRuntime {
  port: ConnectorSettingsPort
  /** The Worker's variables: whether the deployment is Gmail's source, its plain settings there, and the instance values. */
  env: Record<string, string | undefined>
  /** Drops this isolate's kept configuration, after a write ([[CHN737]] D5). */
  invalidate(): void
}

/** A refusal whose body carries more than a code and a message: setting names, missing names or a count, never a value. */
export class SettingsRefusal extends ApiError {
  constructor(
    status: ErrorStatus,
    code: string,
    message: string,
    private readonly extra: Record<string, unknown>,
  ) {
    super(status, code, message)
  }
  override toBody() {
    return { error: { code: this.code, message: this.message, ...this.extra } }
  }
}
