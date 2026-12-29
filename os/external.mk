
# heif-dec (mengubah foto HEIC menjadi JPEG) termasuk "examples" libheif, yang
# dimatikan oleh Buildroot.
LIBHEIF_CONF_OPTS += -DWITH_EXAMPLES=ON -DWITH_EXAMPLE_HEIF_THUMB=OFF -DWITH_EXAMPLE_HEIF_VIEW=OFF \
	-DWITH_FFMPEG_DECODER=OFF
