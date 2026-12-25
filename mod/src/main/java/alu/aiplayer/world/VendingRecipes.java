package alu.aiplayer.world;

import java.util.Map;

import net.minecraft.item.ItemStack;
import net.minecraft.nbt.NBTTagCompound;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;

import alu.aiplayer.bridge.RpcException;
import alu.aiplayer.util.J;
import alu.aiplayer.util.Names;
import alu.aiplayer.util.Nbt;
import alu.aiplayer.util.Reflect;

/** Read-only native trade rules, not a trade action or a claim that this player is eligible. */
public final class VendingRecipes {
    private VendingRecipes() {}

    public static JsonObject rules(String id, int meta) {
        JsonObject out = new JsonObject();
        JsonArray matches = new JsonArray();
        J.put(out,
            "source", "installed Vending Machine TradeDatabase",
            "scope", "static trade rules, not current player unlocks, wallet, remaining quota or cooldown");
        try {
            Class<?> dbClass = Class.forName("com.cubefury.vendingmachine.trade.TradeDatabase");
            Object db = Reflect.constant(dbClass, "INSTANCE");
            Map<?, ?> groups = Reflect.call(dbClass, db, "getTradeGroups");
            for (Object group : groups.values()) {
                for (Object trade : Reflect.<Iterable<?>>call(group, "getTrades")) {
                    JsonArray products = items(trade, "toItems");
                    boolean found = false;
                    for (JsonElement e : products) {
                        JsonObject product = e.getAsJsonObject();
                        if (product.has("id") && id.equals(product.get("id").getAsString()) && (meta < 0 || meta == product.get("meta").getAsInt())) found = true;
                    }
                    if (!found) continue;
                    JsonObject r = J.obj(
                        "group", Reflect.call(group, "getId").toString(), "cooldownSeconds", Reflect.field(group, "cooldown"),
                        "maxTrades", Reflect.field(group, "maxTrades"), "products", products, "inputs", items(trade, "fromItems"),
                        "nonConsumedItems", items(trade, "nonConsumedItems"));
                    JsonArray currency = new JsonArray();
                    for (Object cost : Reflect.<Iterable<?>>field(trade, "fromCurrency")) currency.add(saved(cost));
                    r.add("currency", currency);
                    JsonArray requirements = new JsonArray();
                    for (Object condition : Reflect.<Iterable<?>>call(group, "getRequirements")) requirements.add(saved(condition));
                    r.add("requirements", requirements);
                    matches.add(r);
                }
            }
        } catch (ClassNotFoundException e) {
            out.addProperty("unavailable", "Vending Machine is not installed");
        } catch (ReflectiveOperationException e) {
            throw new RpcException("invalid", "cannot read the native trade rules: " + e);
        }
        out.add("trades", matches);
        return out;
    }

    private static JsonElement saved(Object value) throws ReflectiveOperationException {
        NBTTagCompound tag = (NBTTagCompound) Reflect.method(value.getClass(), "writeToNBT", NBTTagCompound.class).invoke(value, new NBTTagCompound());
        Nbt.Limits limits = new Nbt.Limits();
        limits.depth = 30;
        limits.list = 10000;
        limits.chars = 1000000;
        JsonElement json = Nbt.json(tag, limits);
        if (value.getClass().getName().equals("com.cubefury.vendingmachine.integration.betterquesting.BqCondition")) {
            // A string keeps UUID bits exact across JSON/JavaScript and can be used by get_quest.
            json.getAsJsonObject().addProperty("questId", Reflect.call(value, "getQuestId").toString());
        }
        return json;
    }

    private static JsonArray items(Object trade, String field) throws ReflectiveOperationException {
        JsonArray out = new JsonArray();
        for (Object big : Reflect.<Iterable<?>>field(trade, field)) {
            ItemStack stack = Reflect.call(big, "getBaseStack");
            JsonObject item = stack == null ? new JsonObject() : Names.describe(stack);
            item.addProperty("count", (Integer) Reflect.field(big, "stackSize"));
            if ((Boolean) Reflect.call(big, "hasOreDict")) item.addProperty("ore", (String) Reflect.call(big, "getOreDict"));
            // The native serialized item preserves data-bearing outputs and their exact identity.
            item.add("native", saved(big));
            out.add(item);
        }
        return out;
    }
}
