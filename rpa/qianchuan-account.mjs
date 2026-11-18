import fs from 'node:fs';
import path from 'node:path';
import { CollectError } from './model.mjs';

const ACCOUNT_ID = /^\d{1,64}$/;
const unconfigured = () => new CollectError('已保存的千川户配置无法读取或没有明确的连接映射。', 'account_unconfigured');

export function savedQianchuanAccountId(rpaRoot, { account, accounts,
  dataRoot = process.env.LIVEOPS_DATA_ROOT || (typeof rpaRoot === 'string' ? path.dirname(rpaRoot) : null) } = {}) {
  if (!dataRoot || !path.isAbsolute(dataRoot) || !account?.id || !Array.isArray(accounts) ||
      !accounts.some(item => item.id === account.id)) throw unconfigured();
  let saved;
  try {
    const filename = path.join(dataRoot, 'qianchuan-current-account.json');
    const stat = fs.statSync(filename);
    if (!stat.isFile() || stat.size > 4096) throw unconfigured();
    saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch { throw unconfigured(); }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw unconfigured();
  let selected;
  if (Object.hasOwn(saved, 'accountMappings')) {
    const mappings = saved.accountMappings;
    if (!mappings || typeof mappings !== 'object' || Array.isArray(mappings) ||
        !Object.hasOwn(mappings, account.id)) throw unconfigured();
    selected = mappings[account.id];
  } else if (accounts.length === 1) {
    selected = saved.accountId;
  }
  if (typeof selected !== 'string' || !ACCOUNT_ID.test(selected)) throw unconfigured();
  return selected;
}
