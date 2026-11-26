package mijia.bridge;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import micam.cloud.Device;
import micam.cloud.HomeApiException;
import micam.miss.MissCrypto;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

/** Pure synthetic fixtures: never contacts Xiaomi or a camera. */
public final class LegacyProvisionProbe {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static int checks;
    private static void check(boolean value) { checks++; if (!value) throw new AssertionError("fixture_check_failed"); }
    private static void failure(String reason, int exit, Runnable operation) {
        try { operation.run(); throw new AssertionError("fixture_expected_failure"); }
        catch (LegacyProvision.Failure invalid) {
            check(invalid.reason.equals(reason)); check(invalid.exit == exit);
            check(invalid.getMessage().equals(reason));
        }
    }
    private static Device camera(String model, String ip, boolean online) {
        return new Device("123", "Synthetic camera", model, ip, online);
    }
    private static JsonNode reply(Map<String, Object> result) {
        return JSON.valueToTree(Map.of("code", 0, "result", result));
    }
    private static Map<String, String> query(String source) {
        URI uri = URI.create(source);
        check(uri.getScheme().equals("xiaomi")); check(uri.getUserInfo() == null);
        check(uri.getHost().equals("192.168.1.25")); check(uri.getFragment() == null);
        Map<String, String> output = new HashMap<>();
        for (String item : uri.getRawQuery().split("&")) {
            String[] pair = item.split("=", 2);
            check(pair.length == 2);
            check(output.put(URLDecoder.decode(pair[0], StandardCharsets.UTF_8),
                    URLDecoder.decode(pair[1], StandardCharsets.UTF_8)) == null);
        }
        return output;
    }
    public static void main(String[] args) {
        LegacyProvision.validateArgs(new String[]{"cn", "123", "456", "789"}); check(true);
        for (String[] invalid : new String[][] {null, {}, {"cn", "123", "456"},
                {null, "1", "2", "3"}, {"xx", "1", "2", "3"}, {"cn", "01", "2", "3"},
                {"cn", "1", "-2", "3"}, {"cn", "1", "2", "3\n"},
                {"cn", "1", "2", "1234567890123456789012345678901"}}) {
            failure("invalid_request", 7, () -> LegacyProvision.validateArgs(invalid));
        }
        for (String valid : new String[]{"10.0.0.1", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.1.25"}) {
            check(LegacyProvision.privateIPv4(valid));
        }
        for (String invalid : new String[]{null, "", "localhost", "camera.local", "127.0.0.1", "0.0.0.0", "8.8.8.8",
                "169.254.1.1", "172.15.0.1", "172.32.0.1", "100.64.0.1", "192.169.1.1", "192.168.001.2",
                "192.168.1.256", "192.168.1.1:32761", "192.168.1.1/path", "192.168.1.1\n", "::1", "0xc0a80101", "3232235777"}) {
            check(!LegacyProvision.privateIPv4(invalid));
        }
        Device camera = camera(LegacyProvision.MODEL, "192.168.1.25", true);
        check(LegacyProvision.selectDevice(List.of(camera), "123") == camera);
        failure("camera_not_in_home", 7, () -> LegacyProvision.selectDevice(List.of(camera), "124"));
        failure("unsupported_transport", 1, () -> LegacyProvision.selectDevice(List.of(camera("chuangmi.camera.061a01", "192.168.1.25", true)), "123"));
        failure("camera_offline", 4, () -> LegacyProvision.selectDevice(List.of(camera(LegacyProvision.MODEL, "192.168.1.25", false)), "123"));
        failure("legacy_lan_unavailable", 7, () -> LegacyProvision.selectDevice(List.of(camera(LegacyProvision.MODEL, "8.8.8.8", true)), "123"));
        MissCrypto.Keys keys = MissCrypto.generateKeys();
        try {
            String password = "synthetic+/&=?#% 中文";
            Map<String, String> plain = query(LegacyProvision.sourceUrl(camera,
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", password)), keys));
            check(plain.size() == 3); check(plain.get("password").equals(password));
            check(plain.get("uid").equals("synthetic-UID_123")); check(plain.get("model").equals(LegacyProvision.MODEL));
            check(!plain.containsKey("sign")); check(!plain.containsKey("client_private"));
            String sign = "synthetic+/signed==", devicePublic = "ab".repeat(32);
            Map<String, String> signed = query(LegacyProvision.sourceUrl(camera,
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", password,
                            "signForAppData", sign, "p2p_dev_public_key", devicePublic)), keys));
            check(signed.size() == 6); check(!signed.containsKey("password"));
            check(signed.get("sign").equals(sign)); check(signed.get("device_public").equals(devicePublic));
            check(signed.get("client_public").equals(keys.publicHex())); check(signed.get("client_private").equals(keys.privateHex()));
            for (JsonNode invalid : Arrays.asList(null, JSON.valueToTree(List.of()), JSON.valueToTree(Map.of("code", "0", "result", Map.of())),
                    JSON.valueToTree(Map.of("code", -1, "message", "SYNTHETIC_SECRET", "result", Map.of())),
                    JSON.valueToTree(Map.of("code", 0, "result", List.of())), reply(Map.of()),
                    reply(Map.of("p2p_id", "synthetic/UID", "password", password)),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", 123)),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", "bad\npassword")),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", "bad\u007fpassword")),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", "x".repeat(513))),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "password", "")),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "signForAppData", sign)),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "signForAppData", "bad&sign", "p2p_dev_public_key", devicePublic)),
                    reply(Map.of("p2p_id", "synthetic-UID_123", "signForAppData", sign, "p2p_dev_public_key", "ab")))) {
                failure("backend_failed", 3, () -> LegacyProvision.sourceUrl(camera, invalid, keys));
            }
        } finally { Arrays.fill(keys.privateScalar(), (byte) 0); }
        for (JsonNode expired : List.<JsonNode>of(JSON.valueToTree(Map.of("code", 3)),
                JSON.valueToTree(Map.of("message", "SERVICETOKEN_EXPIRED")),
                JSON.valueToTree(Map.of("message", "serviceToken expired")))) {
            try { LegacyProvision.checkedDevicePassReply(expired); throw new AssertionError("expected_expiration"); }
            catch (HomeApiException error) { check(error.reason().equals("session_expired")); }
        }
        JsonNode plainOk = reply(Map.of());
        check(LegacyProvision.checkedDevicePassReply(plainOk) == plainOk);
        check(LegacyProvision.checkedDevicePassReply(null) == null);
        AtomicInteger calls = new AtomicInteger(), renewals = new AtomicInteger();
        check(LegacyProvision.requestWithRenewal(() -> {
            if (calls.incrementAndGet() == 1) throw new HomeApiException("session_expired");
            return "renewed";
        }, renewals::incrementAndGet).equals("renewed"));
        check(calls.get() == 2); check(renewals.get() == 1);
        calls.set(0); renewals.set(0);
        try {
            LegacyProvision.requestWithRenewal(() -> { calls.incrementAndGet(); throw new HomeApiException("session_expired"); }, renewals::incrementAndGet);
            throw new AssertionError("expected_expired");
        } catch (HomeApiException error) { check(error.reason().equals("session_expired")); }
        check(calls.get() == 2); check(renewals.get() == 1);
        calls.set(0); renewals.set(0);
        try {
            LegacyProvision.requestWithRenewal(() -> { calls.incrementAndGet(); throw new HomeApiException("home_request_rejected"); }, renewals::incrementAndGet);
            throw new AssertionError("expected_rejected");
        } catch (HomeApiException error) { check(error.reason().equals("home_request_rejected")); }
        check(calls.get() == 1); check(renewals.get() == 0);
        calls.set(0);
        failure("authentication_required", 2, () -> LegacyProvision.requestWithRenewal(() -> {
            calls.incrementAndGet(); throw new HomeApiException("session_expired");
        }, () -> { throw new LegacyProvision.Failure(2, "authentication_required"); }));
        check(calls.get() == 1);
        System.out.println("{\"success\":true,\"checks\":" + checks + "}");
    }
}
