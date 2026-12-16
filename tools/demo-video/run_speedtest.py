# Run the repo's CDNSpeedTest CLI in this cloud container: outbound traffic only works through the HTTPS proxy and the
# container has no DNS of its own, so the direct-socket precheck / pre-resolve mark every node "DNS" dead. Disable those
# two steps; the downloads themselves go through urllib (which honours HTTPS_PROXY) exactly as in the app.
import sys
sys.path.insert(0, "/home/user/biboost/tools/cdn-speedtest-app/core")
import speedtest
speedtest.precheck = lambda hosts, timeout: {}
speedtest.pre_resolve = lambda hosts: None
sys.argv = ["speedtest.py"] + sys.argv[1:]
speedtest.main()
