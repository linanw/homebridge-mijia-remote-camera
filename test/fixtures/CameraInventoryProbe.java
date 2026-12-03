package mijia.bridge;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.JsonNode;
import micam.cloud.Home;
import micam.cloud.HomeApiException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;

public class CameraInventoryProbe {
    public static void main(String[] args) throws Exception {
        ObjectMapper json = new ObjectMapper();
        JsonNode first = json.readTree("""
            {"code":0,"result":{"device_info":[{"did":"9007199254740993123","name":"Camera","model":"brand.camera.a",
            "isOnline":false,"localip":"fd00::3","mac":"00-11-22-33-44-55","token":"private-field"},
            {"did":"10","model":"brand.fan.a"}],"has_more":true,"max_did":"10"}}
            """);
        JsonNode second = json.readTree("""
            {"code":0,"result":{"device_info":[{"did":"9007199254740993124","name":"Camera","model":"brand.camera.b",
            "isOnline":true,"localip":"private-field","mac":"invalid"}],"has_more":false}}
            """);
        AtomicInteger page = new AtomicInteger();
        Map<String, Map<String,String>> cameras = new LinkedHashMap<>();
        var devices = CameraInventory.list((path, payload) -> {
            var request = (Map<?,?>) payload;
            if (!path.equals("/v2/home/home_device_list") || !request.get("home_id").toString().equals("456")
                    || !request.get("home_owner").toString().equals("123")) throw new AssertionError();
            int n = page.getAndIncrement();
            if (!request.get("start_did").equals(n == 0 ? "" : "10")) throw new AssertionError();
            return n == 0 ? first : second;
        }, new Home("456","123","",false), cameras);
        if (devices.size() != 3 || cameras.size() != 2 || page.get() != 2) throw new AssertionError();
        if (!cameras.get("9007199254740993123").equals(Map.of("name","Camera","id","9007199254740993123","ip","fd00::3","mac","00-11-22-33-44-55"))) throw new AssertionError();
        if (!cameras.get("9007199254740993124").get("ip").isEmpty() || !cameras.get("9007199254740993124").get("mac").isEmpty()) throw new AssertionError();
        try {
            CameraInventory.list((path, payload) -> first, new Home("456","123","",false), cameras);
            throw new AssertionError();
        } catch (HomeApiException expected) {
            if (!expected.reason().equals("device_pagination_incomplete")) throw expected;
        }
    }
}
