import type { CloudHost } from './cloud-api';

/** 两处表单使用同一份候选规则。引用失效时保留原 ID，绝不静默退回直连。 */
export function fillJumpHosts(select: HTMLSelectElement, hosts: CloudHost[], selected = '', self?: string, english = false): void {
  select.replaceChildren(new Option(english ? 'Direct connection' : '直接连接', ''));
  for (const host of hosts) {
    if (host.id === self || host.jumpHostId) continue;
    const reason = host.fingerprint ? '' : english ? ' (verify fingerprint first)' : '（请先验证指纹）';
    const option = new Option(`${host.name} · ${host.username}@${host.host}:${host.port}${reason}`, host.id);
    option.disabled = !host.fingerprint;
    select.add(option);
  }
  select.value = selected;
  if (selected && !select.value) {
    select.add(new Option(english ? 'Jump host unavailable' : '跳板机不可用', selected, false, true));
  }
}

export function jumpName(hosts: CloudHost[], id: string): string {
  return hosts.find(host => host.id === id)?.name ?? id;
}
