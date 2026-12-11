// rules for running tack on a server: proxmox (qm, pct, pvesh, …), lvm, zfs and network
// tools. none of what these change lives in the workspace, so a snapshot can't undo it:
// looking is read, changing is process (asks in auto), and anything that throws data away
// (destroy, rollback, remove) is destructive. commands run inside a guest are judged like
// the same command over ssh.
import { carry, catastrophic, isFlag, positionals, resolveWord, v } from './shell-rules.ts'
import { criticalDir } from './shell-guard.ts'
import type { Call, Ctx, Rule, V } from './shell-rules.ts'
import type { Effect } from '../types.ts'

const HELP = /^(-h|--help|help|-v|-V|--version|version)$/

/** read verbs, destructive verbs, and what everything else does */
function verbs(read: string[], destroy: string[], otherwise: Effect, what: string, valued: string[] = []): Rule {
  return (c) => {
    const pos = positionals(c.args, valued)
    const sub = pos[0]?.text ?? ''
    if (!sub || HELP.test(sub)) return v('read')
    if (read.includes(sub)) return v('read')
    if (destroy.includes(sub)) return v('destructive', `${c.name} ${sub} ${pos[1] ? pos[1].raw + ' ' : ''}throws away ${what} for good`)
    return v(otherwise, `${c.name} ${sub} changes ${what}`)
  }
}

/**
 * `pct exec 111 -- cmd`, `qm guest exec 104 -- cmd`: a command on another machine, judged
 * like ssh. `skip` = how many positionals come before the command (exec 111 → 2)
 */
function inGuest(c: Call, x: Ctx, where: string, skip: number): V {
  const dd = c.args.findIndex((a) => a.text === '--' && !a.quoted)
  const words = dd >= 0 ? c.args.slice(dd + 1) : positionals(c.args).slice(skip)
  if (!words.length) return v('outward', `${c.name} opens a shell in ${where}`)
  const inner = x.recurse(words.map((w) => w.text).join(' '))
  if (inner.effect === 'destructive') return carry(v('destructive', `${c.name} in ${where}: ${inner.reason ?? 'the command looks destructive'}`), inner)
  return carry(v('outward', `${c.name} runs \`${words.map((w) => w.raw).join(' ').slice(0, 60)}\` in ${where}`), inner)
}

const qmBase = verbs(['list', 'status', 'config', 'pending', 'showcmd', 'listsnapshot', 'cloudinit', 'wait'], ['destroy', 'rollback', 'delsnapshot'], 'process', 'a virtual machine')
export const qm: Rule = (c, x) => {
  const pos = positionals(c.args)
  const sub = pos[0]?.text ?? ''
  if (sub === 'guest') {
    const op = pos[1]?.text ?? ''
    if (op === 'exec') return inGuest(c, x, `VM ${pos[2]?.text ?? '?'}`, 3)
    if (op === 'cmd' && /^(ping|info|get-\w+|network-get-interfaces|fsfreeze-status)$/.test(pos[3]?.text ?? '')) return v('read')
    return v('outward', `qm guest ${op} acts inside VM ${pos[2]?.text ?? '?'}`)
  }
  if (sub === 'disk' && ['unlink', 'detach'].includes(pos[1]?.text ?? '')) return v('destructive', `qm disk ${pos[1]?.text} removes a disk from VM ${pos[2]?.text ?? '?'}`)
  if (sub === 'unlink') return v('destructive', `qm unlink removes disks from VM ${pos[1]?.text ?? '?'}`)
  return qmBase(c, x)
}

const pctBase = verbs(['list', 'status', 'config', 'pending', 'listsnapshot', 'df', 'cpusets', 'fsck'], ['destroy', 'rollback', 'delsnapshot'], 'process', 'a container')
export const pct: Rule = (c, x) => {
  const pos = positionals(c.args)
  const sub = pos[0]?.text ?? ''
  if (sub === 'exec' || sub === 'enter') return inGuest(c, x, `container ${pos[1]?.text ?? '?'}`, 2)
  if (sub === 'push') return v('outward', `pct push copies a file into container ${pos[1]?.text ?? '?'}`)
  if (sub === 'pull') return v('process', `pct pull copies a file out of container ${pos[1]?.text ?? '?'}`)
  if (sub === 'restore' && c.args.some((a) => a.text === '--force')) return v('destructive', `pct restore --force overwrites container ${pos[1]?.text ?? '?'}`)
  return pctBase(c, x)
}

export const qmrestore: Rule = (c) => (c.args.some((a) => a.text === '--force') ? v('destructive', 'qmrestore --force overwrites an existing VM') : v('process', 'qmrestore creates a VM from a backup'))

/** machine-wide settings: swap, kernel modules, sysctl, boot, firmware, file attributes, network managers */
const SYSTEM: Record<string, Rule> = {
  swapon: (c) => (c.args.every((a) => /^(-s|--summary|--show(=.*)?|--noheadings|--raw|--bytes)$/.test(a.text)) ? v('read') : v('process', 'swapon changes swap')),
  swapoff: () => v('process', 'swapoff changes swap (and can run the machine out of memory)'),
  modprobe: (c) => (c.args.some((a) => /^(-n|--dry-run|-c|--showconfig|-D|--show-depends)$/.test(a.text)) ? v('read') : v('process', 'modprobe loads or unloads kernel modules')),
  rmmod: () => v('process', 'rmmod unloads a kernel module'),
  insmod: () => v('process', 'insmod loads a kernel module'),
  depmod: () => v('process', 'depmod rewrites kernel module indexes'),
  sysctl: (c) => (c.args.some((a) => a.text.includes('=') || /^(-w|--write|-p|--load|--system)$/.test(a.text)) ? v('process', 'sysctl changes kernel settings') : v('read')),
  setfacl: (c, x) => {
    if (c.args.some((a) => isFlag(a) && (a.text === '--recursive' || (!a.text.startsWith('--') && /R/.test(a.text))))) {
      for (const t of positionals(c.args, ['-m', '-M', '-x', '-X', '--modify', '--modify-file', '--remove', '--remove-file', '--set', '--set-file'])) {
        const abs = resolveWord(t, x)
        const k = abs ? criticalDir(abs) : null
        if (k) return catastrophic(`setfacl -R changes ${k === '~' ? 'your whole home directory' : k} recursively`, c.words.map((w) => w.raw).join(' '))
      }
    }
    return v('process', 'setfacl changes file permissions (ACLs)')
  },
  mount: (c) => (!positionals(c.args, ['-t', '-o', '-O', '-L', '-U']).length && !c.args.some((a) => /^(-a|--all)$/.test(a.text)) ? v('read') : v('process', 'mount changes mounted filesystems')),
  umount: () => v('process', 'umount detaches a filesystem'),
  hostnamectl: verbs(['status', 'show'], [], 'process', 'the hostname'),
  timedatectl: verbs(['status', 'show', 'list-timezones', 'timesync-status', 'show-timesync'], [], 'process', 'the clock and time zone'),
  localectl: verbs(['status', 'list-locales', 'list-keymaps', 'list-x11-keymap-models', 'list-x11-keymap-layouts'], [], 'process', 'locale settings'),
  'update-grub': () => v('process', 'update-grub rewrites the boot menu'),
  'grub-install': () => v('process', 'grub-install writes a boot loader'),
  'grub-mkconfig': (c) => (c.args.some((a) => a.text === '-o' || a.text.startsWith('--output')) ? v('process', 'grub-mkconfig rewrites the boot menu') : v('read')),
  'update-initramfs': () => v('process', 'update-initramfs rebuilds the boot image'),
  mkinitcpio: () => v('process', 'mkinitcpio rebuilds the boot image'),
  dracut: () => v('process', 'dracut rebuilds the boot image'),
  efibootmgr: (c) => (c.args.some((a) => /^(-B|--delete-bootnum|-b|--bootnum)$/.test(a.text)) && c.args.some((a) => /^(-B|--delete-bootnum)$/.test(a.text)) ? v('destructive', 'efibootmgr -B deletes a boot entry') : c.args.every((a) => /^(-v|--verbose)$/.test(a.text)) ? v('read') : v('process', 'efibootmgr changes firmware boot entries')),
  bootctl: verbs(['status', 'list', 'is-installed', 'random-seed'], ['remove'], 'process', 'the boot loader'),
  kexec: () => v('destructive', 'kexec swaps out the running kernel'),
  hdparm: (c) => {
    if (c.args.some((a) => /^--(security-erase|security-erase-enhanced|trim-sector-ranges|write-sector|fwdownload|make-bad-sector|dco-restore)/.test(a.text))) return catastrophic('hdparm erases or rewrites a disk at the hardware level', c.words.map((w) => w.raw).join(' '))
    return c.args.every((a) => !isFlag(a) || /^-[iItTCgrH]+$/.test(a.text)) ? v('read') : v('process', 'hdparm changes disk settings')
  },
  nvme: (c) => {
    const sub = positionals(c.args)[0]?.text ?? ''
    if (/^(format|sanitize|delete-ns|detach-ns|fw-download|fw-commit)$/.test(sub)) return catastrophic(`nvme ${sub} erases or rewrites a disk`, c.words.map((w) => w.raw).join(' '))
    return /^(list|list-subsys|id-ctrl|id-ns|smart-log|error-log|fw-log|show-regs|get-feature|version|help)?$/.test(sub) ? v('read') : v('process', `nvme ${sub} changes a disk`)
  },
  setcap: () => v('process', 'setcap gives a program extra privileges'),
  chattr: () => v('process', 'chattr changes file attributes (immutable, append-only…)'),
  ufw: verbs(['status', 'show', 'app'], ['reset'], 'process', 'the firewall'),
  'firewall-cmd': (c) => (c.args.every((a) => /^--(state|list-\w+|get-\w+|query-\w+|zone=.*|permanent)$/.test(a.text)) ? v('read') : v('process', 'firewall-cmd changes the firewall')),
  nmcli: (c) => (positionals(c.args).some((p) => /^(add|delete|del|modify|mod|up|down|connect|disconnect|reload|load|import|on|off|set-hostname|wifi)$/.test(p.text)) ? v('process', 'nmcli changes network connections') : v('read')),
  resolvectl: verbs(['status', 'query', 'statistics', 'service', 'openpgp', 'tlsa', 'log-level'], [], 'process', 'dns settings'),
}

export const RULES_HOST: Record<string, Rule> = {
  ...SYSTEM,
  qm,
  pct,
  qmrestore,
  pvesh: verbs(['get', 'ls', 'usage'], ['delete'], 'process', 'proxmox configuration'),
  pvesm: verbs(['status', 'list', 'path', 'scan', 'nfsscan', 'cifsscan', 'glusterfsscan', 'iscsiscan', 'lvmscan', 'lvmthinscan', 'zfsscan', 'export'], ['free', 'remove', 'prune-backups'], 'process', 'proxmox storage'),
  pveam: verbs(['available', 'list'], ['remove'], 'process', 'container templates'),
  pveum: verbs(['list', 'permissions'], ['delete'], 'process', 'proxmox users and permissions'),
  pvecm: verbs(['status', 'nodes', 'expected', 'qdevice'], ['delnode'], 'process', 'the proxmox cluster'),
  pvenode: verbs(['config', 'task'], [], 'process', 'proxmox node settings'),
  pveceph: verbs(['status'], ['purge', 'destroy'], 'process', 'ceph'),
  'pve-firewall': verbs(['status', 'compile', 'localnet', 'simulate'], [], 'process', 'the proxmox firewall'),
  'ha-manager': verbs(['status', 'config', 'groupconfig'], ['remove'], 'process', 'high availability'),
  vzdump: () => v('process', 'vzdump writes a backup to proxmox storage (and prunes old ones per its retention)'),
  // lvm
  lvs: () => v('read'), vgs: () => v('read'), pvs: () => v('read'), lvdisplay: () => v('read'), vgdisplay: () => v('read'), pvdisplay: () => v('read'),
  lvscan: () => v('read'), vgscan: () => v('read'), pvscan: () => v('read'),
  lvremove: (c) => v('destructive', `lvremove ${positionals(c.args).map((w) => w.raw).join(' ')} deletes logical volumes`),
  vgremove: (c) => v('destructive', `vgremove ${positionals(c.args).map((w) => w.raw).join(' ')} deletes a volume group`),
  pvremove: () => v('destructive', 'pvremove wipes lvm labels from a disk'),
  lvreduce: () => v('destructive', 'lvreduce shrinks a volume (data past the new end is lost)'),
  ...Object.fromEntries(['lvcreate', 'lvextend', 'lvresize', 'lvrename', 'lvchange', 'lvconvert', 'vgcreate', 'vgextend', 'vgreduce', 'vgchange', 'vgrename', 'pvcreate', 'pvresize', 'pvmove'].map((n) => [n, () => v('process', `${n} changes lvm volumes`)])),
  // zfs
  zfs: verbs(['list', 'get', 'diff', 'holds', 'userspace', 'groupspace', 'projectspace', 'wait'], ['destroy', 'rollback'], 'process', 'zfs datasets'),
  zpool: verbs(['list', 'status', 'get', 'iostat', 'history', 'events', 'wait'], ['destroy', 'labelclear', 'remove', 'detach', 'split'], 'process', 'zfs pools'),
  // network
  ifreload: () => v('process', 'ifreload applies network configuration (it can cut this machine off the network)'),
  ifup: () => v('process', 'ifup changes network interfaces'),
  ifdown: () => v('process', 'ifdown takes a network interface down (it can cut this machine off the network)'),
  ip: (c) => {
    const pos = positionals(c.args, ['-n', '-netns', '-f', '-family', '-b', '-batch', '-rc', '-rcvbuf'])
    const verb = pos[1]?.text ?? ''
    if (!verb || /^(show|list|lst|ls|get|monitor|help)$/.test(verb) || pos[0]?.text === 'help') return v('read')
    return v('process', `ip ${pos[0]?.text ?? ''} ${verb} changes the network setup`)
  },
  iptables: firewall, ip6tables: firewall, ebtables: firewall, arptables: firewall,
  nft: (c) => {
    const sub = positionals(c.args, ['-f', '--file', '-I', '--includepath'])[0]?.text ?? ''
    return !c.args.some((a) => a.text === '-f' || a.text === '--file') && (sub === 'list' || sub === 'describe' || (!sub && c.args.every((a) => /^-(c|a|n|s|j|t|y|e|v|nn|nnn)$/.test(a.text)))) ? v('read') : v('process', 'nft changes the firewall')
  },
  // block layer
  dmsetup: verbs(['ls', 'info', 'table', 'status', 'deps', 'targets', 'version', 'udevcookies'], ['remove', 'remove_all', 'wipe_table'], 'process', 'device-mapper devices'),
  losetup: (c) => (c.args.some((a) => /^(-d|-D|--detach|--detach-all)$/.test(a.text)) || positionals(c.args).length > 1 ? v('process', 'losetup changes loop devices') : v('read')),
  cryptsetup: verbs(['status', 'luksDump', 'isLuks', 'luksUUID', 'tcryptDump', 'bitlkDump', 'benchmark'], ['luksFormat', 'erase', 'luksErase', 'luksKillSlot', 'luksRemoveKey'], 'process', 'encrypted volumes'),
}

function firewall(c: Call): V {
  const listing = c.args.some((a) => /^(-L|--list|-S|--list-rules)$/.test(a.text) || /^-[a-zA-Z]*[LS][a-zA-Z]*$/.test(a.text))
  const changing = c.args.some((a) => /^(-A|--append|-D|--delete|-I|--insert|-R|--replace|-F|--flush|-X|--delete-chain|-N|--new-chain|-P|--policy|-Z|--zero|-E|--rename-chain)$/.test(a.text))
  return listing && !changing ? v('read') : v('process', `${c.name} changes the firewall`)
}

