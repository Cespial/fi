/**
 * Hace de CLI de agente: campo con su marco y su barra de estado, cursor en él,
 * estado por OSC 7501 y pegado entre corchetes. Obedece a lo que se le envía:
 * `permiso` abre un menú, `trabaja` lo deja ocupado, `sale` termina. Apunta en
 * `~/recibido-<primer argumento>` cada lectura, con los controles a la vista.
 * Lo que se escribe sin Enter se queda en su campo. Deja su PID en `~/pid-…`.
 * Con opciones y sin nombre toma el de su carpeta; el encargo con que nace, lo enseña.
 * `USR1` lo deja trabajando sin que se lo pidan.
 * `USR2` da por terminado el trabajo.
 */
export const AGENTE_FALSO = `#!/usr/bin/perl
use utf8; binmode STDOUT, ':utf8'; $| = 1;
my $nombre = @ARGV && $ARGV[0] !~ /^-/ ? $ARGV[0] : ($ENV{PWD} =~ m{([^/]+)$})[0];
my @dicho = ("Hola, soy $nombre.");
if (@ARGV > 2) { utf8::decode($ARGV[-1]); push @dicho, "Encargo: $ARGV[-1]" }
my ($menu, $borrador) = ('', '');
open my $p, '>', "$ENV{HOME}/pid-$nombre"; print $p $$; close $p;
my $raya = '─' x 60;
sub estado { print "\\e]7501;state=$_[0]\\e\\\\" }
sub pintar {
  print "\\e[H\\e[2J", map { "$_\\r\\n" } @dicho;
  if ($menu) { print "$raya\\r\\n ¿Ejecutar $menu?\\r\\n ❯ 1. Sí\\r\\n   2. No\\r\\n\\e[?25l"; return }
  (my $campo = $borrador) =~ s/\\r/\\r\\n  /g;
  print "\\r\\n$raya\\r\\n❯ $campo\\e7\\r\\n$raya\\r\\n  modelo falso · 7 %\\e8\\e[?25h";
}
$SIG{USR1} = sub { estado('working') };
$SIG{USR2} = sub { push @dicho, 'Listo.'; pintar(); estado('done') };
system 'stty raw -echo';
print "\\e[?2004h"; pintar(); estado('idle');
while (1) {
  my $n = sysread STDIN, my $b, 65536;
  next if !defined $n;
  last if !$n;
  utf8::decode($b);
  (my $visible = $b) =~ s/([\\x00-\\x1f\\x7f])/sprintf '<%02x>', ord $1/ge;
  open my $o, '>>:utf8', "$ENV{HOME}/recibido-$nombre"; print $o "$visible\\n"; close $o;
  if ($menu) {
    # Como Codex: un Enter acepta la primera, diga lo que diga lo pegado.
    my $e = $b =~ /^([12])$/ ? $1 : $b =~ /\\r$/ ? 1 : next;
    push @dicho, "Elegiste $e para $menu."; $menu = ''; pintar(); estado('done'); next;
  }
  my $enviado = $b =~ s/\\r$//;
  $b =~ s/\\e\\[20[01]~//g;
  $borrador .= $b;
  1 while $borrador =~ s/[^\\x7f]\\x7f//; $borrador =~ s/\\x7f//g;
  if (!$enviado) { pintar(); next }
  ($b, $borrador) = ($borrador, '');
  last if $b eq 'sale';
  push @dicho, "Dijiste: " . $b =~ s/\\r/ ⏎ /gr;
  $menu = 'npm run migrate' if $b eq 'permiso';
  pintar();
  estado($menu ? 'blocked:kind=permission' : $b eq 'trabaja' ? 'working' : 'done');
}
print "\\e[H\\e[2J\\e[?2004l\\e[?25h"; estado('clear'); system 'stty sane';
`
