#!/usr/bin/env bash
set -euo pipefail
python3 - <<'PY'
from pathlib import Path
relay = Path('docker/relay.Dockerfile').read_text()
app = Path('Dockerfile').read_text()
assert 'FROM strfry-build AS relay' not in relay, 'relay runtime must not include the compiler/build tree'
for source in [relay, app]:
    for line in source.splitlines():
        if line.startswith('FROM ') and ':' in line.split()[1]:
            assert '@sha256:' in line, 'external base image must be digest pinned'
    assert 'org.opencontainers.image.source' in source
    assert 'org.opencontainers.image.revision' in source
    assert 'USER 10001:10001' in source
assert '/usr/share/strfry-source' in relay
assert '--production' in app
assert 'AS portal' in app and 'AS moderation' in app
assert 'https://github.com/divinevideo/armada-discord-bridge' in Path('packages/portal/web/src/App.tsx').read_text()
print('PASS image contract: pinned non-root runtimes, source labels, GPL source, and public fork link')
PY
# Render synthetic inputs in an empty environment. Never inspect or echo an
# operator's Compose configuration or load a local .env in this check.
python3 - <<'PY'
import json, os, subprocess
env = {'PATH': os.environ['PATH'], 'HOME': os.environ['HOME']}
for name in ('POSTGRES_PASSWORD', 'PORTAL_SEAL_KEY', 'DISCORD_CLIENT_ID',
             'DISCORD_CLIENT_SECRET', 'DISCORD_TOKEN', 'BRIDGE_CHANNELS'):
    env['PUBLIC_' + name] = 'synthetic-' + name
env.update(PUBLIC_PORTAL_PORT='18787', PUBLIC_PORTAL_BASE_URL='https://example.invalid',
           PUBLIC_PRODUCER_PASSWORD='synthetic-producer', PUBLIC_SOURCE_SHA='1' * 40,
           PUBLIC_COMMUNITY_ORGS=json.dumps({'a' * 64: 'synthetic'}),
           PUBLIC_CAPACITY_CONTRACT_FILE='/tmp/synthetic-capacity.json')
cmd = ['docker', 'compose', '--env-file', '/dev/null', '-p', 'synthetic',
       '-f', 'docker-compose.public.yml', 'config', '--format', 'json']
portal = json.loads(subprocess.check_output(cmd, env=env))['services']['public-portal']
settings = portal['environment']
assert settings['DATABASE_URL'] == 'postgres://bridge_producer:synthetic-producer@public-postgres/bridge_public'
assert settings['PORTAL_SCHEMA_MODE'] == 'verify'
assert settings['MODERATION_COMMUNITY_ORGS'] == env['PUBLIC_COMMUNITY_ORGS']
assert portal['build']['args']['VCS_REF'] == env['PUBLIC_SOURCE_SHA']
assert 'MODERATION_SOURCE_SHA' not in settings
mount, = portal['volumes']
assert mount['source'] == env['PUBLIC_CAPACITY_CONTRACT_FILE']
assert mount['target'] == settings['MODERATION_CAPACITY_CONTRACT_FILE'] and mount['read_only']
assert mount['type'] == 'bind' and not mount.get('bind', {}).get('create_host_path', False)
print('PASS public Compose producer identity, schema verification, scope and capacity contract')

# An operator opts out of the Divine lookups by setting them empty. A variable
# Compose does not forward, or forwards with `:-`, opts them back in.
env['PORTAL_SEAL_KEY'] = 'synthetic-seal'
def environments(file, extra):
    cmd = ['docker', 'compose', '--env-file', '/dev/null', '-p', 'synthetic', '--profile', '*',
           '-f', file, 'config', '--format', 'json']
    services = json.loads(subprocess.check_output(cmd, env={**env, **extra}))['services']
    return {name: service.get('environment') or {} for name, service in services.items()}
servers = {'DIVINE_NAME_SERVER': 'https://names.divine.video', 'DIVINE_API_SERVER': 'https://api.divine.video'}
for file, prefix, names in (('docker-compose.yml', '', ('bridge', 'portal')),
                            ('docker-compose.public.yml', 'PUBLIC_', ('public-portal',))):
    unset, empty = environments(file, {}), environments(file, {prefix + key: '' for key in servers})
    for name in names:
        for key, default in servers.items():
            assert unset[name][key] == default, (file, name, key)
            assert empty[name][key] == '', (file, name, key)
print('PASS Compose forwards the Divine lookup opt-out')
PY
