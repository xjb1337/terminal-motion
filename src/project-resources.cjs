const fs = require('node:fs/promises');
const path = require('node:path');

async function projectResources(cwd, cli) {
  if (!path.isAbsolute(cwd) || !['pi', 'antigravity'].includes(cli)) throw Error('请选择项目和 CLI。');
  const result = { Skills: [], [cli === 'pi' ? 'Extensions' : 'Plugins']: [], MCP: [] };
  const notices = [];
  async function entries(relative) {
    try { return await fs.readdir(path.join(cwd, relative), { withFileTypes: true }); }
    catch (err) { if (err.code !== 'ENOENT') notices.push(relative + ' 无法读取'); return []; }
  }
  const roots = ['.'];
  let current = cwd;
  const parents = [];
  while (!(await fs.stat(path.join(current, '.git')).catch(() => null))) {
    const parent = path.dirname(current);
    if (parent === current) break;
    parents.push(path.relative(cwd, parent));
    current = parent;
  }
  if (await fs.stat(path.join(current, '.git')).catch(() => null)) roots.push(...parents);
  const agentDirs = roots.flatMap(root => (cli === 'pi' ? ['.agents'] : ['.agents', '.agent', '_agents', '_agent']).map(dir => path.join(root, dir)));
  const skillDirs = agentDirs.map(dir => path.join(dir, 'skills'));
  if (cli === 'pi') skillDirs.unshift('.pi/skills');
  for (const folder of skillDirs) {
    for (const entry of await entries(folder)) {
      const file = path.join(folder, entry.name, 'SKILL.md');
      if ((await fs.stat(path.join(cwd, file)).catch(() => null))?.isFile()) result.Skills.push(file);
    }
  }
  if (cli === 'pi') {
    for (const entry of await entries('.pi/extensions')) {
      if (entry.isDirectory() || /\.(?:[cm]?js|ts)$/.test(entry.name)) result.Extensions.push('.pi/extensions/' + entry.name);
    }
  } else {
    for (const dir of agentDirs) {
      const folder = path.join(dir, 'plugins');
      for (const entry of await entries(folder)) {
        const plugin = path.join(folder, entry.name);
        for (const manifest of ['plugin.json', '.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json']) {
          if ((await fs.stat(path.join(cwd, plugin, manifest)).catch(() => null))?.isFile()) {
            result.Plugins.push(plugin);
            break;
          }
        }
      }
    }
  }
  const configs = cli === 'pi' ? ['.pi/mcp.json'] : agentDirs.map(dir => path.join(dir, 'mcp_config.json'));
  for (const config of configs) {
    try {
      const filename = path.join(cwd, config);
      if ((await fs.stat(filename)).size > 1024 * 1024) throw Error();
      const json = JSON.parse((await fs.readFile(filename, 'utf8')).replace(/^\uFEFF/, ''));
      for (const name of Object.keys(json.mcpServers || {})) result.MCP.push(name + ' · ' + config);
    } catch (err) { if (err.code !== 'ENOENT') notices.push(config + ' 无法读取'); }
  }
  return { groups: result, notices };
}
module.exports = { projectResources };
