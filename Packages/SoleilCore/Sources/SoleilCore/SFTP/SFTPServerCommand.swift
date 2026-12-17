import Foundation

/// How the file browser reaches an SFTP server.
///
/// - `.subsystem`: `ssh -s host sftp`, the normal way.
/// - `.command`: for servers whose `Subsystem sftp` is off. ssh runs the server's own
///   `sftp-server` binary as a command, else a small SFTP v3 server in Perl (`perlServer`).
/// - `.root`: the same through `sudo -n` (never a sudo password), for managing files as root.
///
/// The command goes through `/bin/sh -c '…'` (`RemoteScript.posix`), so the login shell does not
/// matter; stdin stays the SFTP stream.
public enum SFTPServerMode: String, Codable, Sendable {
    case subsystem
    case command
    case root
}

public enum SFTPServerCommand {
    /// Where distributions put OpenSSH's sftp-server.
    static let serverPaths = [
        "/usr/lib/openssh/sftp-server", "/usr/libexec/openssh/sftp-server", "/usr/lib/ssh/sftp-server",
        "/usr/libexec/sftp-server", "/usr/lib/sftp-server", "/usr/libexec/ssh/sftp-server",
        "/usr/local/libexec/sftp-server", "/usr/local/lib/sftp-server", "/usr/sbin/sftp-server",
        "/opt/homebrew/libexec/sftp-server",
    ]

    /// Printed on stderr when the server has neither sftp-server nor Perl.
    public static let missingMarker = "SOLEIL-NO-SFTP-SERVER"

    /// The remote command for `.command` and `.root`; nil for `.subsystem`.
    /// `perlOnly` skips the binaries (tests).
    public static func script(for mode: SFTPServerMode, perlOnly: Bool = false) -> RemoteScript? {
        let prefix: String
        switch mode {
        case .subsystem: return nil
        case .command: prefix = ""
        case .root: prefix = "sudo -n "
        }
        var lines: [String] = []
        if !perlOnly {
            lines.append("for p in \(serverPaths.joined(separator: " ")); do if [ -x \"$p\" ]; then exec \(prefix)\"$p\"; fi; done")
            lines.append("if command -v sftp-server >/dev/null 2>&1; then exec \(prefix)sftp-server; fi")
        }
        let encoded = Data(perlServer.utf8).base64EncodedString()
        lines.append("if command -v perl >/dev/null 2>&1; then exec \(prefix)perl -MMIME::Base64 -e \"eval decode_base64 shift; exit 1\" \(encoded); fi")
        lines.append("echo \(missingMarker) >&2")
        lines.append("exit 127")
        return .posix(lines.joined(separator: "\n"))
    }

    /// A minimal SFTP version 3 server: what `SFTPClient` uses, plus `posix-rename@openssh.com`.
    /// Sent base64-encoded as an argument, so it may contain any characters.
    static let perlServer = #"""
    use strict; use warnings; use Fcntl; use Cwd ();
    binmode STDIN; binmode STDOUT;
    my %h; my $next = 0;
    sub rd { my $n = shift; my $b = ""; while (length($b) < $n) { my $r = sysread(STDIN, $b, $n - length($b), length($b)); exit 0 unless $r; } return $b; }
    sub out { my $d = shift; my $o = 0; while ($o < length $d) { my $w = syswrite(STDOUT, $d, length($d) - $o, $o); exit 0 unless defined $w; $o += $w; } }
    sub snd { my ($t, $p) = @_; my $d = pack("C", $t) . $p; out(pack("N", length $d) . $d); }
    sub str { return pack("N", length $_[0]) . $_[0]; }
    sub gu32 { my $r = shift; return unpack("N", substr($$r, 0, 4, "")); }
    sub gs { my $r = shift; my $l = gu32($r); return substr($$r, 0, $l, ""); }
    sub status { my ($id, $c, $m) = @_; snd(101, pack("NN", $id, $c) . str($m) . str("")); }
    sub ok { status($_[0], 0, "Success"); }
    sub fail { my $id = shift; my $c = $!{ENOENT} ? 2 : ($!{EACCES} || $!{EPERM}) ? 3 : 4; status($id, $c, "$!"); }
    sub attrs {
      my @s = @_; return pack("N", 0) unless @s;
      my $z = $s[7]; my $hi = int($z / 4294967296);
      return pack("N", 15) . pack("NN", $hi, $z - $hi * 4294967296) . pack("NNNNN", $s[4], $s[5], $s[2], $s[8], $s[9]);
    }
    sub gattrs {
      my $r = shift; my $f = gu32($r); my %a;
      if ($f & 1) { my $hi = gu32($r); my $lo = gu32($r); $a{size} = $hi * 4294967296 + $lo; }
      if ($f & 2) { $a{uid} = gu32($r); $a{gid} = gu32($r); }
      if ($f & 4) { $a{perm} = gu32($r); }
      if ($f & 8) { $a{atime} = gu32($r); $a{mtime} = gu32($r); }
      if ($f & 0x80000000) { my $n = gu32($r); for (1 .. 2 * $n) { gs($r); } }
      return \%a;
    }
    sub apply {
      my ($p, $fh, $a) = @_; my $t = defined $fh ? $fh : $p;
      if (defined $a->{size}) { truncate($t, $a->{size}) or return 0; }
      if (defined $a->{perm}) { chmod($a->{perm} & 07777, $t) or return 0; }
      if (defined $a->{uid}) { chown($a->{uid}, $a->{gid}, $t) or return 0; }
      if (defined $a->{mtime}) { utime($a->{atime}, $a->{mtime}, $t) or return 0; }
      return 1;
    }
    sub canon {
      my $p = shift; $p = "." if $p eq "";
      $p = Cwd::getcwd() . "/" . $p unless substr($p, 0, 1) eq "/";
      my @o; for my $c (split m{/}, $p) { next if $c eq "" || $c eq "."; if ($c eq "..") { pop @o; } else { push @o, $c; } }
      my $n = "/" . join("/", @o); my $r = Cwd::abs_path($n); return defined $r ? $r : $n;
    }
    sub handle { my $v = shift; $next++; my $k = "h$next"; $h{$k} = $v; return $k; }
    my $init = rd(unpack("N", rd(4)));
    snd(2, pack("N", 3) . str("posix-rename\@openssh.com") . str("1"));
    while (1) {
      my $len = unpack("N", rd(4)); my $p = rd($len);
      my $t = unpack("C", substr($p, 0, 1, "")); my $id = gu32(\$p);
      if ($t == 16) { snd(104, pack("NN", $id, 1) . str(canon(gs(\$p))) . str("") . pack("N", 0)); }
      elsif ($t == 17 || $t == 7) { my $f = gs(\$p); my @s = $t == 17 ? stat($f) : lstat($f); if (@s) { snd(105, pack("N", $id) . attrs(@s)); } else { fail($id); } }
      elsif ($t == 8) { my $e = $h{gs(\$p)}; my @s = $e && $e->{fh} ? stat($e->{fh}) : (); if (@s) { snd(105, pack("N", $id) . attrs(@s)); } else { status($id, 4, "bad handle"); } }
      elsif ($t == 11) { my $d = gs(\$p); my $dh; if (opendir($dh, $d)) { snd(102, pack("N", $id) . str(handle({ dir => $dh, path => $d }))); } else { fail($id); } }
      elsif ($t == 12) {
        my $e = $h{gs(\$p)}; if (!$e || !$e->{dir}) { status($id, 4, "bad handle"); next; }
        my @n; while (@n < 100) { my $x = readdir($e->{dir}); last unless defined $x; push @n, $x; }
        if (!@n) { status($id, 1, "End of file"); next; }
        my $b = ""; for my $x (@n) { my @s = lstat("$e->{path}/$x"); $b .= str($x) . str($x) . attrs(@s); }
        snd(104, pack("NN", $id, scalar @n) . $b);
      }
      elsif ($t == 4) { my $k = gs(\$p); my $e = delete $h{$k}; if (!$e) { status($id, 4, "bad handle"); } elsif ($e->{dir}) { closedir($e->{dir}); ok($id); } else { close($e->{fh}) ? ok($id) : fail($id); } }
      elsif ($t == 3) {
        my $f = gs(\$p); my $fl = gu32(\$p); my $a = gattrs(\$p);
        my $m = ($fl & 1) && ($fl & 2) ? O_RDWR : ($fl & 2) ? O_WRONLY : O_RDONLY;
        $m |= O_APPEND if $fl & 4; $m |= O_CREAT if $fl & 8; $m |= O_TRUNC if $fl & 16; $m |= O_EXCL if $fl & 32;
        my $fh; if (sysopen($fh, $f, $m, defined $a->{perm} ? $a->{perm} & 07777 : 0666)) { binmode $fh; snd(102, pack("N", $id) . str(handle({ fh => $fh, path => $f }))); } else { fail($id); }
      }
      elsif ($t == 5) {
        my $e = $h{gs(\$p)}; my $hi = gu32(\$p); my $lo = gu32(\$p); my $n = gu32(\$p);
        if (!$e || !$e->{fh}) { status($id, 4, "bad handle"); next; }
        $n = 262144 if $n > 262144; my $b = "";
        if (!sysseek($e->{fh}, $hi * 4294967296 + $lo, 0)) { fail($id); next; }
        my $r = sysread($e->{fh}, $b, $n); if (!defined $r) { fail($id); } elsif ($r == 0) { status($id, 1, "End of file"); } else { snd(103, pack("N", $id) . str($b)); }
      }
      elsif ($t == 6) {
        my $e = $h{gs(\$p)}; my $hi = gu32(\$p); my $lo = gu32(\$p); my $d = gs(\$p);
        if (!$e || !$e->{fh}) { status($id, 4, "bad handle"); next; }
        if (!sysseek($e->{fh}, $hi * 4294967296 + $lo, 0)) { fail($id); next; }
        my $o = 0; my $bad = 0; while ($o < length $d) { my $w = syswrite($e->{fh}, $d, length($d) - $o, $o); if (!defined $w) { $bad = 1; last; } $o += $w; }
        $bad ? fail($id) : ok($id);
      }
      elsif ($t == 9) { my $f = gs(\$p); apply($f, undef, gattrs(\$p)) ? ok($id) : fail($id); }
      elsif ($t == 10) { my $e = $h{gs(\$p)}; if (!$e || !$e->{fh}) { status($id, 4, "bad handle"); next; } apply($e->{path}, $e->{fh}, gattrs(\$p)) ? ok($id) : fail($id); }
      elsif ($t == 13) { unlink(gs(\$p)) ? ok($id) : fail($id); }
      elsif ($t == 14) { my $f = gs(\$p); my $a = gattrs(\$p); mkdir($f, defined $a->{perm} ? $a->{perm} & 07777 : 0777) ? ok($id) : fail($id); }
      elsif ($t == 15) { rmdir(gs(\$p)) ? ok($id) : fail($id); }
      elsif ($t == 18) { my $o = gs(\$p); my $n = gs(\$p); if (-e $n || -l $n) { status($id, 4, "File exists"); } else { rename($o, $n) ? ok($id) : fail($id); } }
      elsif ($t == 200) { my $x = gs(\$p); if ($x eq "posix-rename\@openssh.com") { my $o = gs(\$p); my $n = gs(\$p); rename($o, $n) ? ok($id) : fail($id); } else { status($id, 8, "Unsupported"); } }
      else { status($id, 8, "Unsupported"); }
    }
    """#
}

extension SSHTunnelCommand {
    /// `sftpArguments` for a server mode: `.subsystem` is `-s host sftp`, the others run
    /// `SFTPServerCommand` as the remote command.
    public static func sftpArguments(for options: SSHTunnelOptions, reusing controlPath: String? = nil,
                                     mode: SFTPServerMode) -> [String] {
        let subsystem = sftpArguments(for: options, reusing: controlPath)
        guard let script = SFTPServerCommand.script(for: mode) else { return subsystem }
        // Same options, but `host command` instead of `-s host sftp`.
        var args = Array(subsystem.dropLast(3))
        args += ["--", options.trimmedHost, script.command]
        return args
    }
}
