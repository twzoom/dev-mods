# Source with the absolute plugin directory as the first argument.
case "$1" in
    /*) ;;
    *) echo 'Expected an absolute py-flow directory' >&2; return 1 ;;
esac
if [ ! -x "$1/bin/pr-flow" ] || [ ! -x "$1/bin/py-check" ]; then
    echo 'Missing py-flow wrappers' >&2
    return 1
fi
# Remove an earlier activation before promoting this checkout.
_py_flow_path="$1/bin"
_py_flow_rest="$PATH:"
while [ -n "$_py_flow_rest" ]; do
    _py_flow_entry=${_py_flow_rest%%:*}
    _py_flow_rest=${_py_flow_rest#*:}
    if [ "$_py_flow_entry" != "$1/bin" ]; then
        _py_flow_path="$_py_flow_path:$_py_flow_entry"
    fi
done
export PATH="$_py_flow_path"
unset _py_flow_path _py_flow_rest _py_flow_entry
