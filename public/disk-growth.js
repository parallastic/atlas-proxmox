import { isOwner } from './access.js';
const G = 2 ** 30;
export async function showDiskGrowth(g, h) {
  const { overlay, modal, bytes, esc, demo, facts } = h;
  const cfg = h.config(),
    account = h.user(),
    target = h.target(g);
  if (
    g.template ||
    cfg.protectedIds?.includes(+g.vmid) ||
    (!demo && (!isOwner(h) || !cfg.growEnabled || !cfg.machineSettingsEnabled))
  )
    return;
  const vm = g.type === 'qemu';
  const send = (payload) => h.request('/api/disk-growth', { ...target, ...payload });
  modal(
    'Increase disk size',
    `<section class="op-cap"><h3>${esc(g.name || 'Machine')} · ${vm ? 'VM' : 'LXC'} ${g.vmid} · ${esc(g.node)}</h3><div class="op-volume" role="status">Checking managed disks and available space…</div></section>`,
    'op-dialog',
  );
  const el = overlay.querySelector('.op-volume');
  const valid = () => overlay.open && overlay.contains(el) && h.user() === account;
  try {
    const { disks, token } = demo
      ? {
          disks: [
            {
              disk: vm ? 'scsi0' : 'rootfs',
              storage: 'lab-pool',
              size: g.maxdisk || 24 * G,
              free: 40 * G,
              limit: 32,
            },
          ],
        }
      : await send({ action: 'review' });
    if (!valid()) return;
    if (!disks.length) {
      el.textContent =
        'No eligible managed disk was found. Atlas needs a writable, independently owned volume with a verified size on active storage. Check the machine and storage in Proxmox.';
      return;
    }
    el.innerHTML = `<label>Managed disk<div class="select"><select aria-label="Managed disk">${disks.map((disk, index) => `<option value="${index}">${esc(disk.disk)} · ${esc(disk.storage)} · ${bytes(disk.size)}</option>`).join('')}</select>${h.i('ChevronDown', 15)}</div></label><div class="op-volume"></div>`;
    const select = el.querySelector('select'),
      panel = el.querySelector('.op-volume');
    function render() {
      const d = disks[Number(select.value)];
      panel.innerHTML = facts([
        ['Current disk size', bytes(d.size)],
        ['Storage free', bytes(d.free)],
        ['Maximum increase', d.limit + ' GiB'],
      ]);
      if (!d.limit) {
        panel.insertAdjacentHTML('beforeend', '<p>No room to grow while keeping 8 GiB in reserve.</p>');
        return;
      }
      panel.insertAdjacentHTML(
        'beforeend',
        `<form><label>Increase by (GiB)<input name="amount" type="number" min="1" max="${d.limit}" step="1" value="1" required></label>
      <div class="op-danger"><strong>Permanent increase to ${esc(d.disk)} on ${esc(d.storage)}</strong><p>Check your backup first. Atlas cannot shrink this disk. This changes the machine’s allocation and leaves at least 8 GiB of reported storage free at review time.</p>
      <p>${vm ? 'After resizing, expand the partition and filesystem inside the VM to use the extra space.' : 'After resizing, check available space inside the container. Some filesystems need a separate expansion.'}</p>
      <p class="op-plan"></p><label>Type <code></code> to confirm<input autocomplete="off" spellcheck="false" name="phrase" required></label></div>
      <button class="primary" disabled type="submit">${demo ? 'Simulate growth' : 'Increase disk size'}</button></form>`,
      );
      const form = panel.querySelector('form'),
        { amount, phrase } = form.elements,
        b = form.querySelector('button');
      function plan() {
        const n = amount.valueAsNumber;
        const expected = 'GROW ' + target.node + '/' + target.vmid + '/' + d.disk + ' +' + n + ' GiB';
        form.querySelector('.op-plan').textContent = amount.validity.valid
          ? bytes(d.size) + ' → ' + bytes(d.size + n * G)
          : 'Choose a whole number between 1 and ' + d.limit + '.';
        form.querySelector('code').textContent = amount.validity.valid ? expected : 'a valid amount first';
        b.disabled = !amount.validity.valid || phrase.value !== expected;
      }
      form.oninput = plan;
      plan();
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (!valid() || b.disabled || !panel.contains(form)) return;
        select.disabled = amount.disabled = phrase.disabled = b.disabled = true;
        form.oninput = null;
        try {
          const payload = {
            action: 'grow',
            token,
            disk: d.disk,
            amount: amount.valueAsNumber,
            confirmation: phrase.value,
          };
          panel.textContent = 'Checking the disk and requesting growth…';
          if (demo) {
            panel.textContent = 'Simulation complete. No disk was modified.';
            return;
          }
          const job = await send(payload);
          if (!valid()) return;
          panel.textContent = 'Proxmox is resizing the disk. Closing this window leaves the task running.';
          for (let n = 0; n < 60; n++) {
            await new Promise((resolve) => setTimeout(resolve, n < 4 ? 1200 : 4000));
            if (!valid()) return;
            const result = await send({ action: 'status', token: job.token });
            if (!valid()) return;
            if (result.state === 'complete') {
              panel.textContent =
                'Verified ' +
                d.disk +
                ' at ' +
                bytes(result.size) +
                '. ' +
                (vm
                  ? 'Expand the partition and filesystem inside the VM if needed.'
                  : 'Check the filesystem inside the container.');
              void h.refresh();
              return;
            }
          }
          panel.textContent =
            'This task is taking longer than expected. Check Task history before making another change.';
        } catch (error) {
          if (valid())
            panel.textContent = error.message + ' Check Task history and the disk size before retrying.';
        }
      };
    }
    select.onchange = render;
    render();
  } catch (error) {
    if (valid()) el.textContent = error.message;
  }
}
