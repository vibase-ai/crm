// A connector's OAuth connect across the two databases ([[CORE758]] D9, [[CHN211]] D7), `connect-mailbox.ts`'s counterpart for a connector: the credential goes to the control database first, then the CRM unit runs with the same connection id.
// The two writes are not atomic, so their order and the compensation are the guarantee: whatever fails, the CRM database never holds a connection without a credential; the most that can be left behind is a sealed row that nothing reads. A live
// connection of the same connector and account is reconnected: the unit updates it and the older credential rows are removed once the connect has committed.
import {
  UnitDriftError,
  defineOperation,
  execute,
  readMaybe,
  unit,
  type PreparedOperation,
  type StorageBinding,
} from '@vibase/storage'
import type { PreparedEnv } from '../storage/definition.js'
import { CaptureOwned, connectorCaptureOwnerOperation } from './capture-owner.js'
import { PurgeInProgress, purgeUnfinishedOperation } from './connect.js'
import { connectorUnit, type ConnectorUnitDone, type ConnectorUnitInput } from './connector-unit.js'
import type { CredentialStore } from './credential-store.js'

export interface ConnectConnectorDeps {
  binding: StorageBinding
  credentials: CredentialStore
}
export type ConnectConnectorInput = Omit<ConnectorUnitInput, 'connection_id' | 'mode'> & {
  /** `sealToken`'s output for the credential's JSON. */
  sealed: string
  key_version: number
}

/** A live connection of the provider's account that is not this connector's: the account is connected another way, and a second connection of it cannot exist. */
export class AccountConnected extends Error {
  override name = 'AccountConnected'
  constructor() {
    super('this account is connected through another connector')
  }
}

export interface LiveConnection {
  id: string
  connector: string | null
  /** [[CHN211]] D32: the connection's current own address, the one a reconnect keeps (null if its identity is gone). */
  address: string | null
}

/** The live connection of the provider's account (any connector), or null: what a connect reconnects. */
export function liveConnectionOperation(provider: string, accountId: string): PreparedOperation<LiveConnection | null> {
  return defineOperation<LiveConnection | null>({
    name: 'connections.connect_connector_target',
    mutates: false,
    reads: (qc) => ({
      live: readMaybe(
        qc.db
          .selectFrom('connections')
          .leftJoin('identities', 'identities.id', 'connections.identity_id')
          .select(['connections.id', 'connections.connector', 'identities.value as address'])
          .where('connections.provider', '=', provider)
          .where('connections.account_id', '=', accountId)
          .where('connections.deleted_at', 'is', null),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('live')
          return row
            ? {
                id: String(row.id),
                connector: row.connector === null ? null : String(row.connector),
                address: row.address === null || row.address === undefined ? null : String(row.address),
              }
            : null
        },
      }),
  })
}

/**
 * Throws when nothing was connected: the person retries. `PurgeInProgress`, `CaptureOwned` and `AccountConnected` name the refusals the unit answers; any other error is a failure of a database.
 */
export async function connectConnector(
  deps: ConnectConnectorDeps,
  env: PreparedEnv,
  input: ConnectConnectorInput,
): Promise<ConnectorUnitDone> {
  const { sealed, key_version, ...rest } = input
  const identity = { kind: 'tenant' as const, actorId: env.actor.id, organizationId: env.organizationId }
  const provider = rest.installed.provider.id
  const live = (await execute(deps.binding, identity, liveConnectionOperation(provider, rest.account_id))).value
  if (live && live.connector !== rest.installed.id) throw new AccountConnected()
  const connectionId = live?.id ?? env.newId()
  // 1. The credential. A failure here has written nothing.
  const credentialId = env.newId()
  await deps.credentials.insert({
    id: credentialId,
    connectionId,
    sealed,
    keyVersion: key_version,
    createdBy: env.actor.id,
    createdAt: env.now.toISOString(),
  })
  // 2. The CRM unit. A failure takes the row of step 1 back, by its id alone: an older credential of a live connection stays.
  let done: ConnectorUnitDone
  try {
    done = (
      await execute(
        deps.binding,
        identity,
        connectorUnit(env, { ...rest, connection_id: connectionId, mode: 'connect' }, (d) => d),
      )
    ).value
  } catch (err) {
    try {
      await deps.credentials.deleteById(credentialId)
    } catch {
      console.error(`[connector] ${rest.installed.id}: credential not removed after a failed connect`)
    }
    // The unit's assertions answer one drift: ask whether a purge, or another connection's capture of the address, is the reason.
    if (err instanceof UnitDriftError) {
      if ((await execute(deps.binding, identity, purgeUnfinishedOperation(rest.account_id, provider))).value)
        throw new PurgeInProgress()
      if (
        rest.capabilities.includes('capture') &&
        (
          await execute(
            deps.binding,
            identity,
            connectorCaptureOwnerOperation(rest.address, provider, {
              only: 'any',
              kind: rest.kind,
              exceptId: connectionId,
            }),
          )
        ).value
      )
        throw new CaptureOwned()
    }
    throw err
  }
  // 3. A reconnect's older rows. The connect has committed and stands: readers take the newest row, and the next rotation removes the rest.
  if (!done.created) {
    try {
      await deps.credentials.deleteOthers(connectionId, credentialId)
    } catch {
      console.error(`[connector] ${rest.installed.id}: old credentials not removed after reconnect`)
    }
  }
  return done
}
