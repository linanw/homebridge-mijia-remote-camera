package mijia.bridge;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import micam.cloud.Device;
import micam.cloud.Home;
import micam.cloud.HomeApiException;
import micam.cloud.MiCloud;
import micam.creds.CredentialStore;
import micam.creds.Credentials;
import micam.miss.MissCrypto;

import java.io.OutputStream;
import java.io.PrintStream;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.Supplier;

/** Private IPC only: successful stdout contains device-scoped credentials. Never log it. */
public final class LegacyProvision {
    private static final ObjectMapper JSON = new ObjectMapper();
    private static final PrintStream OUTPUT = System.out;
    private static final Set<String> REGIONS = Set.of("cn", "ru", "de", "sg", "us", "i2");
    private static final Set<String> CLOUD_REASONS = Set.of("invalid_home_selection", "invalid_home_response",
            "missing_home_owner", "invalid_device_response", "device_pagination_incomplete",
            "home_request_failed", "home_request_rejected", "session_expired");
    static final String MODEL = "chuangmi.camera.xiaobai";
    private final CredentialStore store = new CredentialStore();
    private Credentials credentials;
    private MiCloud cloud;
    private boolean renewed;

    static final class Failure extends RuntimeException {
        final int exit;
        final String reason;
        Failure(int exit, String reason) { super(reason); this.exit = exit; this.reason = reason; }
    }

    public static void main(String[] args) {
        // Upstream diagnostics must never reach either IPC stdout or Homebridge's logs.
        System.setOut(new PrintStream(OutputStream.nullOutputStream()));
        System.setErr(new PrintStream(OutputStream.nullOutputStream()));
        int exit;
        try { emit(new LegacyProvision().run(args)); exit = 0; }
        catch (Failure failure) { emit(Map.of("success", false, "reason", failure.reason)); exit = failure.exit; }
        catch (HomeApiException failure) {
            String reason = CLOUD_REASONS.contains(failure.reason()) ? failure.reason() : "backend_failed";
            emit(Map.of("success", false, "reason", reason)); exit = "session_expired".equals(reason) ? 2 : 7;
        }
        catch (Exception failure) { emit(Map.of("success", false, "reason", "backend_failed")); exit = 3; }
        System.exit(exit);
    }

    private Map<String, Object> run(String[] args) {
        validateArgs(args);
        try { credentials = store.load(); }
        catch (RuntimeException invalid) { throw new Failure(2, "authentication_required"); }
        credentials.region = args[0];
        cloud = new MiCloud(credentials);
        if (!credentials.hasSession()) renew();
        Home home = new Home(args[1], args[2], "", false);
        Device device = selectDevice(request(() -> CameraInventory.read(cloud, credentials, home)), args[3]);
        MissCrypto.Keys keys = MissCrypto.generateKeys();
        try {
            JsonNode reply = request(() -> checkedDevicePassReply(cloud.call("/device/devicepass",
                    Map.of("did", device.did(), "toSignAppData", keys.publicHex()))));
            String source = sourceUrl(device, reply, keys);
            return Map.of("success", true, "sourceUrl", source);
        } finally { Arrays.fill(keys.privateScalar(), (byte) 0); }
    }

    static void validateArgs(String[] args) {
        if (args == null || args.length != 4 || args[0] == null || !REGIONS.contains(args[0])) throw new Failure(7, "invalid_request");
        for (int i = 1; i < args.length; i++) {
            if (args[i] == null || !args[i].matches("(0|[1-9][0-9]{0,29})")) throw new Failure(7, "invalid_request");
        }
    }

    static Device selectDevice(List<Device> devices, String did) {
        Device selected = devices.stream().filter(device -> device != null && did.equals(device.did())).findFirst()
                .orElseThrow(() -> new Failure(7, "camera_not_in_home"));
        if (!MODEL.equals(selected.model())) throw new Failure(1, "unsupported_transport");
        if (!selected.online()) throw new Failure(4, "camera_offline");
        if (!privateIPv4(selected.localIp())) throw new Failure(7, "legacy_lan_unavailable");
        return selected;
    }

    /** Does not resolve DNS or accept a public, loopback, link-local or alternate-notation target. */
    static boolean privateIPv4(String value) {
        if (value == null || !value.matches("(?:[0-9]{1,3}\\.){3}[0-9]{1,3}")) return false;
        String[] parts = value.split("\\.");
        int[] octets = new int[4];
        for (int i = 0; i < 4; i++) {
            octets[i] = Integer.parseInt(parts[i]);
            if (octets[i] > 255 || !Integer.toString(octets[i]).equals(parts[i])) return false;
        }
        return octets[0] == 10 || octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31
                || octets[0] == 192 && octets[1] == 168;
    }

    /** The low-level client also returns decrypted expiration replies without throwing. */
    static JsonNode checkedDevicePassReply(JsonNode reply) {
        if (reply != null && reply.isObject()) {
            JsonNode code = reply.get("code"), message = reply.get("message");
            if (code != null && code.isIntegralNumber() && code.canConvertToInt() && code.intValue() == 3
                    || message != null && message.isTextual() && Set.of("SERVICETOKEN_EXPIRED", "serviceToken expired").contains(message.textValue())) {
                throw new HomeApiException("session_expired");
            }
        }
        return reply;
    }

    static String sourceUrl(Device device, JsonNode reply, MissCrypto.Keys keys) {
        // Validate again so this builder cannot accidentally forward an arbitrary cloud target.
        selectDevice(List.of(device), device.did());
        if (reply == null || !reply.isObject() || !reply.path("code").isIntegralNumber()
                || !reply.path("code").canConvertToInt() || reply.path("code").asInt() != 0
                || !reply.path("result").isObject()) throw new Failure(3, "backend_failed");
        JsonNode result = reply.path("result");
        String uid = text(result, "p2p_id"), sign = text(result, "signForAppData");
        if (!uid.matches("[A-Za-z0-9_-]{1,128}")) throw new Failure(3, "backend_failed");
        String source = "xiaomi://" + device.localIp() + "?model=" + encode(MODEL) + "&uid=" + encode(uid);
        if (!sign.isEmpty()) {
            String devicePublic = text(result, "p2p_dev_public_key");
            if (!sign.matches("[A-Za-z0-9+/=_-]{1,4096}") || !devicePublic.matches("[a-fA-F0-9]{64}")) {
                throw new Failure(3, "backend_failed");
            }
            source += "&sign=" + encode(sign) + "&device_public=" + encode(devicePublic)
                    + "&client_public=" + encode(keys.publicHex()) + "&client_private=" + encode(keys.privateHex());
        } else {
            String password = text(result, "password");
            if (password.isEmpty() || password.length() > 512 || password.chars().anyMatch(Character::isISOControl)
                    || password.codePoints().anyMatch(value -> value >= 0xd800 && value <= 0xdfff)) {
                throw new Failure(3, "backend_failed");
            }
            source += "&password=" + encode(password);
        }
        return source;
    }

    private static String text(JsonNode value, String key) {
        JsonNode field = value.get(key);
        if (field == null || field.isNull()) return "";
        if (!field.isTextual()) throw new Failure(3, "backend_failed");
        return field.textValue();
    }

    private static String encode(String value) {
        return URLEncoder.encode(value, StandardCharsets.UTF_8).replace("+", "%20");
    }

    static <T> T requestWithRenewal(Supplier<T> call, Runnable renewal) {
        try { return call.get(); }
        catch (HomeApiException failure) {
            if (!"session_expired".equals(failure.reason())) throw failure;
            renewal.run();
            // A second failure is returned unchanged. Never recurse or retry indefinitely.
            return call.get();
        }
    }

    private <T> T request(Supplier<T> call) { return requestWithRenewal(call, this::renew); }

    private void renew() {
        if (renewed || !credentials.canRenew()) throw new Failure(2, "authentication_required");
        renewed = true;
        try {
            cloud.login(null);
            if (!credentials.hasSession()) throw new Failure(2, "authentication_required");
            Path file = store.path();
            Files.createDirectories(file.getParent());
            Files.setPosixFilePermissions(file.getParent(), PosixFilePermissions.fromString("rwx------"));
            Path temp = file.resolveSibling(".credentials-java-" + UUID.randomUUID() + ".tmp");
            try {
                Files.createFile(temp, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")));
                JSON.writeValue(temp.toFile(), credentials);
                Files.move(temp, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } finally { Files.deleteIfExists(temp); }
        } catch (Exception failure) { throw new Failure(2, "authentication_required"); }
    }

    private static void emit(Map<String, Object> value) {
        try {
            // Preserve Unicode regardless of the NAS process's stdout locale.
            OUTPUT.write(JSON.writeValueAsBytes(value)); OUTPUT.write('\n'); OUTPUT.flush();
        } catch (Exception ignored) { }
    }
}
