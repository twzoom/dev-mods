# Source with the absolute plugin directory as the first argument.
case "$1" in
    /*) ;;
    *) echo 'Expected an absolute py-flow directory' >&2; return 1 ;;
esac
if [ ! -x "$1/bin/pr-flow" ] || [ ! -x "$1/bin/py-check" ]; then
    echo 'Missing py-flow wrappers' >&2
    return 1
fi
case ":${PATH}:" in
    *":$1/bin:"*) ;;
    *) export PATH="$1/bin:$PATH" ;;
esac
