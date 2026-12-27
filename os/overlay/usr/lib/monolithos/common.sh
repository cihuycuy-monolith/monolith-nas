# Fungsi bersama installer dan layar konsol (dibaca dengan ".").
version=$(. /usr/lib/os-release && echo "$VERSION_ID")

# Nilai parameter kernel "nama=nilai".
param() {
	for word in $(cat /proc/cmdline); do
		case $word in
		"$1="*) echo "${word#*=}" ;;
		esac
	done | tail -n 1
}

# set_root_password BERKAS_SHADOW SANDI
set_root_password() {
	hash=$(printf '%s\n' "$2" | mkpasswd -m sha512 -P 0) || return 1
	case $hash in
	'$6$'*) sed -i "s|^root:[^:]*:|root:$hash:|" "$1" ;;
	*) return 1 ;;
	esac
}
