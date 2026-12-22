// The core D1 migrations this build expects ([[CORE61]] D2): wrangler records each applied file by name in `d1_migrations`,
// and the Worker compares names only. The hash is checked against the files by `migrations-manifest.test.ts` (D5). Genesis is
// frozen (ruling 135.31, held by `genesis-freeze.test.ts`): a schema change is the next numbered file, `0002_*` onwards, added here in
// the same change that creates it.
export const MIGRATIONS: readonly { readonly name: string; readonly sha256: string }[] = [
  { name: '0001_genesis.sql', sha256: '9e398125015c23f40bb939e2a1e83a5e5bb21aee3017aba27f836e3597f3819d' },
  { name: '0002_logged_interactions.sql', sha256: 'bade735efda64a132a81151b9c2085ee33518019adf0fc0dd89a78129ba07221' },
  { name: '0003_do_not_contact.sql', sha256: '2f5aa5300d8681c96e3d3c12ec9da236411643b8141ccabf97d0ecdb95976103' },
  { name: '0004_purge_schema.sql', sha256: 'd93305d47a41a6b05801e4f90d66b4cd4cb5ce07b90eb1353613e2a601429e2e' },
  { name: '0005_erasure_schema.sql', sha256: '018836709acdce37aea7ba28c65ebb3d8eb98c09ff41ee16279d92f6a0191a9d' },
  { name: '0006_job_back_off.sql', sha256: '80d83f0421a930643046c685ab13ca554c68297847889a3af722911b22dcdef0' },
  { name: '0007_calendar_events.sql', sha256: 'df26b6d0e139abc0d15827387616a179fcde2c1f7f190a3ff483e43519cd536a' },
  { name: '0008_calendar_capture.sql', sha256: 'b6ef20643997ef176d114c511797ab2822cac621be7661575c61f7bc12efc692' },
  {
    name: '0009_connection_sync_streams.sql',
    sha256: 'd35aeb2f7a829f0b98108fe90737a025aaedb43d6ae7b6fedd4a4761b38c8cb5',
  },
  {
    name: '0010_agent_automation_name.sql',
    sha256: 'fe4b21887fb2694f717aaffe5889629f6b54923ac808eb6ff1df961519df0503',
  },
  {
    name: '0011_agent_reserved.sql',
    sha256: '8dcaa962dac61f5b987f3926d1f0cc67e905ce4472c809fa78f44dc863366b2d',
  },
  {
    name: '0012_connection_connectors.sql',
    sha256: '188d25a5825572d729b1d5d5092e9659e25b34f293340eacd5e25f47b72fe266',
  },
  {
    name: '0013_form_submission_kind.sql',
    sha256: '36f1f851fc6c4031d248266c7aa3de9b82702f2bdb6db1556670c293b8e4e83b',
  },
  {
    name: '0014_inbound_endpoints.sql',
    sha256: '2fdae143e38f59283a6a08d9baa34ed54cfdb8864e16eb6f5278a045ae6da6e5',
  },
  {
    name: '0015_inbound_webhooks.sql',
    sha256: '56a5572d574a35f64213b167ad0277319d8b92edc07fab6b6b39ee41b9cd9bf1',
  },
  {
    name: '0016_forms_intake.sql',
    sha256: '51b0ea63664a5265f4bf9894ba940b922fb8e4343a305c3b32929b84d4a8b070',
  },
  {
    name: '0017_whatsapp_channel.sql',
    sha256: '4ec8ab9d62a13cf9a63accee0a894b6bb6dba1807c4d504041f9997513740c2b',
  },
]
