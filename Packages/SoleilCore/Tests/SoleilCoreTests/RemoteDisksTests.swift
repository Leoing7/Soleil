import Foundation
@testable import SoleilCore
import XCTest

final class RemoteDisksTests: XCTestCase {
    func testLinuxListsMountedUnmountedAndRemovableDisks() throws {
        let text = """
        SOLEIL-DISKS-V1 linux
        @@df
        Filesystem     1024-blocks      Used Available Capacity Mounted on
        /dev/nvme0n1p2   100000000  40000000  60000000      40% /
        /dev/sdb1         20000000   1000000  19000000       5% /media/leo/My Disk
        /dev/sdc1        500000000 100000000 400000000      20% /data
        nas:/export       10000000   5000000   5000000      50% /mnt/nas
        tmpfs              1000000         0   1000000       0% /run
        @@lsblk
        NAME="/dev/nvme0n1" PKNAME="" SIZE="512110190592" TYPE="disk" FSTYPE="" LABEL="" MOUNTPOINT="" RM="0" HOTPLUG="0"
        NAME="/dev/nvme0n1p1" PKNAME="/dev/nvme0n1" SIZE="536870912" TYPE="part" FSTYPE="vfat" LABEL="" MOUNTPOINT="/boot/efi" RM="0" HOTPLUG="0"
        NAME="/dev/nvme0n1p2" PKNAME="/dev/nvme0n1" SIZE="511573319680" TYPE="part" FSTYPE="ext4" LABEL="" MOUNTPOINT="/" RM="0" HOTPLUG="0"
        NAME="/dev/nvme0n1p3" PKNAME="/dev/nvme0n1" SIZE="8000000000" TYPE="part" FSTYPE="swap" LABEL="" MOUNTPOINT="[SWAP]" RM="0" HOTPLUG="0"
        NAME="/dev/sdb1" PKNAME="/dev/sdb" SIZE="20480000000" TYPE="part" FSTYPE="exfat" LABEL="My\\x20Disk" MOUNTPOINT="/media/leo/My\\x20Disk" RM="0" HOTPLUG="1"
        NAME="/dev/sdc1" PKNAME="/dev/sdc" SIZE="512000000000" TYPE="part" FSTYPE="ext4" LABEL="data" MOUNTPOINT="/data" RM="0" HOTPLUG="0"
        NAME="/dev/sdd1" PKNAME="/dev/sdd" SIZE="1000000000000" TYPE="part" FSTYPE="ntfs" LABEL="Backup" MOUNTPOINT="" RM="0" HOTPLUG="0"
        NAME="/dev/loop0" PKNAME="" SIZE="1000" TYPE="loop" FSTYPE="squashfs" LABEL="" MOUNTPOINT="/snap/core/1" RM="0" HOTPLUG="0"
        """
        let disks = try XCTUnwrap(RemoteDisks.parse(text))
        XCTAssertEqual(disks.map(\.name), ["系统盘", "Backup", "data", "My Disk", "nas"])
        let byName = Dictionary(uniqueKeysWithValues: disks.map { ($0.name, $0) })
        XCTAssertEqual(byName["系统盘"]?.kind, .system)
        XCTAssertNil(byName["系统盘"]?.release)
        XCTAssertEqual(byName["My Disk"]?.kind, .external)
        XCTAssertEqual(byName["My Disk"]?.release, .eject("/dev/sdb1"))
        XCTAssertEqual(byName["My Disk"]?.available, 19000000 * 1024)
        // A shared server's own data disk is never unmounted from here.
        XCTAssertNil(byName["data"]?.release)
        XCTAssertEqual(byName["Backup"]?.canMount, true)
        XCTAssertEqual(byName["nas"]?.kind, .network)
        XCTAssertNil(byName["nas"]?.release)
    }

    func testMacEjectsWholeExternalDisksButNotTheDiskTheSystemRunsFrom() throws {
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict><key>AllDisksAndPartitions</key><array>
        <dict><key>DeviceIdentifier</key><string>disk4</string><key>OSInternal</key><false/><key>Partitions</key><array>
          <dict><key>DeviceIdentifier</key><string>disk4s2</string><key>Content</key><string>Apple_APFS</string><key>Size</key><integer>100</integer></dict>
        </array></dict>
        <dict><key>DeviceIdentifier</key><string>disk5</string><key>OSInternal</key><false/>
          <key>APFSPhysicalStores</key><array><dict><key>DeviceIdentifier</key><string>disk4s2</string></dict></array>
          <key>APFSVolumes</key><array>
            <dict><key>DeviceIdentifier</key><string>disk5s2s1</string><key>VolumeName</key><string>Mac</string><key>MountPoint</key><string>/</string></dict>
            <dict><key>DeviceIdentifier</key><string>disk5s5</string><key>VolumeName</key><string>Recovery</string><key>MountPoint</key><string>/Volumes/Recovery</string></dict>
            <dict><key>DeviceIdentifier</key><string>disk5s7</string><key>VolumeName</key><string>Extra</string><key>MountPoint</key><string>/Volumes/Extra</string></dict>
          </array></dict>
        <dict><key>DeviceIdentifier</key><string>disk8</string><key>OSInternal</key><false/><key>Partitions</key><array>
          <dict><key>DeviceIdentifier</key><string>disk8s1</string><key>Content</key><string>Microsoft Basic Data</string><key>VolumeName</key><string>system</string><key>MountPoint</key><string>/Volumes/system</string><key>Size</key><integer>300</integer></dict>
          <dict><key>DeviceIdentifier</key><string>disk8s2</string><key>Content</key><string>Apple_APFS</string></dict>
          <dict><key>DeviceIdentifier</key><string>disk8s3</string><key>Content</key><string>Microsoft Basic Data</string><key>VolumeName</key><string>Photos</string><key>Size</key><integer>500</integer></dict>
        </array></dict>
        <dict><key>DeviceIdentifier</key><string>disk9</string><key>OSInternal</key><false/>
          <key>APFSPhysicalStores</key><array><dict><key>DeviceIdentifier</key><string>disk8s2</string></dict></array>
          <key>APFSVolumes</key><array>
            <dict><key>DeviceIdentifier</key><string>disk9s1</string><key>VolumeName</key><string>Data</string><key>MountPoint</key><string>/Volumes/Data</string></dict>
          </array></dict>
        </array></dict></plist>
        """
        let text = """
        SOLEIL-DISKS-V1 darwin
        @@df
        Filesystem   1024-blocks      Used  Available Capacity  Mounted on
        /dev/disk5s2s1  976557744  13430956  304752324     5%    /
        /dev/disk5s5    976557744      1000  304752324     1%    /Volumes/Recovery
        /dev/disk5s7    976557744      1000  304752324     1%    /Volumes/Extra
        /dev/disk3s1    239311296  13434032   26133348    34%    /Volumes/Macintosh HD
        /dev/disk8s1    313555964 253614476   59941488    81%    /Volumes/system
        /dev/disk9s1   1686517060 639236100  997709504    40%    /Volumes/Data
        //leo@nas/share  1000         500        500    50%    /Volumes/share
        @@external
        \(plist)
        """
        let disks = try XCTUnwrap(RemoteDisks.parse(text))
        XCTAssertEqual(disks.map(\.name), ["系统盘", "Macintosh HD", "Data", "Photos", "system", "share"])
        let byName = Dictionary(uniqueKeysWithValues: disks.map { ($0.name, $0) })
        XCTAssertEqual(byName["Data"]?.release, .eject("disk8"))
        XCTAssertEqual(byName["Data"]?.alsoEjects, ["system"])
        XCTAssertEqual(byName["Macintosh HD"]?.kind, .local)
        XCTAssertEqual(byName["Macintosh HD"]?.release, .unmount("disk3s1"))
        XCTAssertEqual(byName["Photos"]?.canMount, true)
        XCTAssertEqual(byName["share"]?.release, .unmount("/Volumes/share"))
        XCTAssertNil(byName["系统盘"]?.release)
    }

    func testWindowsDrives() throws {
        let text = "SOLEIL-DISKS-V1 windows\r\nSOLEIL-DRIVE\tC:\t3\t500\t100\tWindows\r\nSOLEIL-DRIVE\tE:\t2\t64\t60\t\r\nSOLEIL-DRIVE\tF:\t5\t0\t0\tDVD\r\n"
        let disks = try XCTUnwrap(RemoteDisks.parse(text))
        XCTAssertEqual(disks.map(\.mountPoint), ["/C:/", "/E:/"])
        XCTAssertEqual(disks.map(\.kind), [.system, .external])
    }

    func testTargets() {
        XCTAssertTrue(RemoteDisks.isSafeTarget("disk8"))
        XCTAssertTrue(RemoteDisks.isSafeTarget("disk9s1"))
        XCTAssertTrue(RemoteDisks.isSafeTarget("/dev/sdb1"))
        XCTAssertTrue(RemoteDisks.isSafeTarget("/Volumes/My Share"))
        XCTAssertFalse(RemoteDisks.isSafeTarget("-a"))
        XCTAssertFalse(RemoteDisks.isSafeTarget("/dev/../etc/passwd"))
        XCTAssertFalse(RemoteDisks.isSafeTarget("/dev/sdb1\n/dev/sda"))
        XCTAssertFalse(RemoteDisks.isSafeTarget("/etc"))
    }

    func testScriptsAvoidQuotesFishWouldRead() {
        for script in [RemoteDisks.listScript, RemoteDisks.actionScript] {
            XCTAssertFalse(script.source.contains("'"))
            XCTAssertFalse(script.source.contains("\\"))
        }
    }

    /// The real list script on this Mac: the system disk comes first and nothing on its disk can be ejected.
    func testThisMac() throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", RemoteDisks.listScript.source]
        let pipe = Pipe()
        process.standardOutput = pipe
        try process.run()
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let disks = try XCTUnwrap(RemoteDisks.parse(String(decoding: data, as: UTF8.self)))
        XCTAssertEqual(disks.first?.kind, .system)
        XCTAssertNil(disks.first?.release)
        for disk in disks { print("disk:", disk.kind, disk.name, disk.mountPoint ?? "-", disk.release.map { "\($0)" } ?? "-", disk.alsoEjects) }
    }
}
