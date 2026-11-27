// camwatch: prints "1" when any camera is in use by any app, "0" otherwise.
// Prints on start and whenever the state changes. Polls every 2s.
import Foundation
import CoreMediaIO

func cameraInUse() -> Bool {
    var addr = CMIOObjectPropertyAddress(
        mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyDevices),
        mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
        mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
    var size: UInt32 = 0
    guard CMIOObjectGetPropertyDataSize(CMIOObjectID(kCMIOObjectSystemObject), &addr, 0, nil, &size) == 0 else { return false }
    let count = Int(size) / MemoryLayout<CMIOObjectID>.size
    var devices = [CMIOObjectID](repeating: 0, count: count)
    var used: UInt32 = 0
    guard CMIOObjectGetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &addr, 0, nil, size, &used, &devices) == 0 else { return false }
    for dev in devices {
        var a = CMIOObjectPropertyAddress(
            mSelector: CMIOObjectPropertySelector(kCMIODevicePropertyDeviceIsRunningSomewhere),
            mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeWildcard),
            mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementWildcard))
        var running: UInt32 = 0
        var s = UInt32(MemoryLayout<UInt32>.size)
        var u: UInt32 = 0
        if CMIOObjectGetPropertyData(dev, &a, 0, nil, s, &u, &running) == 0, running != 0 { return true }
        _ = s
    }
    return false
}

setvbuf(stdout, nil, _IOLBF, 0)
var last: Bool? = nil
while true {
    let now = cameraInUse()
    if now != last { print(now ? "1" : "0"); last = now }
    Thread.sleep(forTimeInterval: 2)
}
