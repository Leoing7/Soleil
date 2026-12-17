'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseDisks, isSafeTarget, actionScript } = require('../src/core/disks');

const DF_HEAD = 'Filesystem 1024-blocks Used Available Capacity Mounted on';

test('Linux: system disk, removable disk ejects, internal disks stay, unmounted ones mount, network listed', () => {
  const out = ['SOLEIL-DISKS-V1 linux', '@@df', DF_HEAD,
    '/dev/nvme0n1p2 100000 40000 60000 40% /',
    '/dev/sdb1 2000 1000 1000 50% /media/leo/My Disk',
    '/dev/sda1 5000 1000 4000 20% /data',
    'nas:/export 9000 1000 8000 12% /mnt/nas',
    '@@lsblk',
    'NAME="/dev/nvme0n1p1" PKNAME="/dev/nvme0n1" SIZE="1" TYPE="part" FSTYPE="vfat" LABEL="" MOUNTPOINT="/boot/efi" RM="0" HOTPLUG="0"',
    'NAME="/dev/nvme0n1p2" PKNAME="/dev/nvme0n1" SIZE="1" TYPE="part" FSTYPE="ext4" LABEL="" MOUNTPOINT="/" RM="0" HOTPLUG="0"',
    'NAME="/dev/sdb1" PKNAME="/dev/sdb" SIZE="2048000" TYPE="part" FSTYPE="exfat" LABEL="My\\x20Disk" MOUNTPOINT="/media/leo/My Disk" RM="1" HOTPLUG="1"',
    'NAME="/dev/sda1" PKNAME="/dev/sda" SIZE="5120000" TYPE="part" FSTYPE="ext4" LABEL="" MOUNTPOINT="/data" RM="0" HOTPLUG="0"',
    'NAME="/dev/sda2" PKNAME="/dev/sda" SIZE="7" TYPE="part" FSTYPE="ntfs" LABEL="备份" MOUNTPOINT="" RM="0" HOTPLUG="0"',
    'NAME="/dev/sda3" PKNAME="/dev/sda" SIZE="7" TYPE="part" FSTYPE="swap" LABEL="" MOUNTPOINT="[SWAP]" RM="0" HOTPLUG="0"',
    'NAME="/dev/loop0" SIZE="7" TYPE="loop" FSTYPE="squashfs" LABEL="" MOUNTPOINT="/snap/x" RM="0" HOTPLUG="0"'].join('\n');
  const d = parseDisks(out);
  const by = Object.fromEntries(d.map((x) => [x.name, x]));
  assert.deepEqual(d.map((x) => x.name), ['系统盘', '备份', 'data', 'My Disk', 'nas']);
  assert.equal(by['系统盘'].kind, 'system');
  assert.equal(by['系统盘'].available, 60000 * 1024);
  assert.deepEqual(by['My Disk'].release, { action: 'eject', target: '/dev/sdb1' });
  assert.equal(by['My Disk'].mountPoint, '/media/leo/My Disk');
  assert.equal(by.data.release, null, 'an internal disk of a shared server stays mounted');
  assert.equal(by['备份'].canMount, true);
  assert.equal(by.nas.kind, 'network');
});

test('macOS: external volumes eject their whole disk and name the others; system disk never ejects', () => {
  const plist = { AllDisksAndPartitions: [
    { DeviceIdentifier: 'disk4', OSInternal: false, Partitions: [
      { DeviceIdentifier: 'disk4s1', VolumeName: 'EFI', Content: 'EFI' },
      { DeviceIdentifier: 'disk4s2', VolumeName: 'Photos', MountPoint: '/Volumes/Photos', Content: 'Apple_HFS', Size: 100 },
      { DeviceIdentifier: 'disk4s3', VolumeName: 'Backup', Content: 'Microsoft Basic Data', Size: 200 }] },
    { DeviceIdentifier: 'disk5', APFSPhysicalStores: [{ DeviceIdentifier: 'disk4s4' }], APFSVolumes: [
      { DeviceIdentifier: 'disk5s1', VolumeName: 'Work', MountPoint: '/Volumes/Work', Size: 300 }] }] };
  const out = ['SOLEIL-DISKS-V1 darwin', '@@df', DF_HEAD,
    '/dev/disk3s1s1 1000 500 500 50% /',
    '/dev/disk4s2 100 50 50 50% /Volumes/Photos',
    '/dev/disk5s1 300 100 200 34% /Volumes/Work',
    '/dev/disk3s6 10 1 9 10% /System/Volumes/VM',
    '//leo@nas/share 900 100 800 12% /Volumes/share',
    '@@external', JSON.stringify(plist)].join('\n');
  const d = parseDisks(out);
  const by = Object.fromEntries(d.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(by).sort(), ['Backup', 'Photos', 'Work', 'share', '系统盘'].sort());
  assert.equal(by['系统盘'].release, null);
  assert.deepEqual(by.Photos.release, { action: 'eject', target: 'disk4' });
  assert.deepEqual(by.Work.release, { action: 'eject', target: 'disk4' });
  assert.deepEqual(by.Photos.alsoEjects, ['Work']);
  assert.equal(by.Backup.canMount, true);
  assert.deepEqual(by.share.release, { action: 'unmount', target: '/Volumes/share' });
});

test('Windows drives are listed with their browser paths', () => {
  const out = 'SOLEIL-DISKS-V1 windows\r\nDRIVE\tC:\t3\t1000\t400\tSystem\r\nDRIVE\tE:\t2\t64\t60\tUSB\r\nDRIVE\tZ:\t4\t90\t10\t\r\nDRIVE\tD:\t5\t0\t0\t\r\n';
  const d = parseDisks(out);
  assert.deepEqual(d.map((x) => [x.name, x.kind, x.mountPoint]), [['System (C:)', 'system', '/C:/'], ['USB (E:)', 'external', '/E:/'], ['Z:', 'network', '/Z:/']]);
  assert.equal(parseDisks('nothing here'), null);
});

test('action targets: only disk names of the system, never options or paths elsewhere', () => {
  for (const ok of ['disk4', 'disk4s2', '/dev/sdb1', '/dev/mapper/x-y', '/Volumes/My Disk']) assert.ok(isSafeTarget(ok), ok);
  for (const bad of ['', '-f', '/etc/passwd', '/dev/../etc', 'disk4;reboot', '/dev/sdb1\nrm', '/Volumes/../x', 'C:']) assert.ok(!isSafeTarget(bad), bad);
  assert.match(actionScript('eject', "/Volumes/it's"), /t='\/Volumes\/it'\\''s'/);
});
