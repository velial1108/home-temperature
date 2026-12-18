import { Bot, webhookCallback, InlineKeyboard } from "grammy";

// ===== КЭШ СОСТОЯНИЯ В ПАМЯТИ =====
let cachedState = null;

async function loadState(env) {
    if (cachedState) return cachedState;
    try {
        const raw = await env.HISTORY_KV.get("state");
        if (!raw) {
            cachedState = {
                history: [], batteryWarningSent: false, batteryCriticalSent: false,
                offlineNotified: false, lowTempStreak: 0, lowTempNotified: false,
                extremeTempNotified: false,
            };
            return cachedState;
        }
        const parsed = JSON.parse(raw);
        cachedState = {
            history: (parsed.history || []).map(h => ({ time: new Date(h.time), temp: h.temp })),
            batteryWarningSent: !!parsed.batteryWarningSent,
            batteryCriticalSent: !!parsed.batteryCriticalSent,
            offlineNotified: !!parsed.offlineNotified,
            lowTempStreak: parsed.lowTempStreak || 0,
            lowTempNotified: !!parsed.lowTempNotified,
            extremeTempNotified: !!parsed.extremeTempNotified,
        };
        return cachedState;
    } catch (e) {
        console.error("Ошибка загрузки KV:", e.message);
        cachedState = {
            history: [], batteryWarningSent: false, batteryCriticalSent: false,
            offlineNotified: false, lowTempStreak: 0, lowTempNotified: false,
            extremeTempNotified: false,
        };
        return cachedState;
    }
}

async function saveState(env, state, force = false) {
    if (!force) {
        const now = Date.now();
        if (state._lastSaved && (now - state._lastSaved) < 5 * 60 * 1000) return;
    }
    const payload = {
        history: state.history.map(h => ({ time: h.time.toISOString(), temp: h.temp })),
        batteryWarningSent: state.batteryWarningSent,
        batteryCriticalSent: state.batteryCriticalSent,
        offlineNotified: state.offlineNotified,
        lowTempStreak: state.lowTempStreak || 0,
        lowTempNotified: state.lowTempNotified,
        extremeTempNotified: state.extremeTempNotified,
    };
    try {
        await env.HISTORY_KV.put("state", JSON.stringify(payload));
        state._lastSaved = Date.now();
    } catch (e) {
        console.error("Ошибка записи KV:", e.message);
    }
}

// ===== TELEGRAM (всегда) =====
async function sendTelegramMessage(env, text) {
    try {
        const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
        await bot.api.sendMessage(env.TELEGRAM_CHAT_ID, text, { parse_mode: 'HTML' });
        console.log(`[TG] ${text.replace(/\n/g, ' ')}`);
    } catch (e) {
        console.error('TG error:', e.message);
    }
}

// ===== NTFY (только push, без интерактива) =====
async function sendNtfyMessage(env, title, message) {
    const topic = env.NTFY_TOPIC;
    try {
        await fetch(`https://ntfy.sh/${topic}`, {
            method: 'POST',
            headers: { 'Title': title, 'Priority': 'high' },
            body: message,
        });
        console.log(`[ntfy] ${title}`);
    } catch (e) {
        console.error('ntfy error:', e.message);
    }
}

// ===== ЭКСТРЕННОЕ УВЕДОМЛЕНИЕ (Telegram + ntfy) =====
async function sendEmergencyAlert(env, htmlText, ntfyTitle) {
    const plainText = htmlText.replace(/<[^>]*>/g, '');
    await Promise.all([
        sendTelegramMessage(env, htmlText),
        sendNtfyMessage(env, ntfyTitle, plainText),
    ]);
}

// ===== ДАННЫЕ С ДАТЧИКА =====
async function fetchSensorData(env) {
    const url = `https://api.iot.yandex.net/v1.0/devices/${env.DEVICE_ID}`;
    const response = await fetch(url, { headers: { "Authorization": `Bearer ${env.IOT_TOKEN}` } });
    if (!response.ok) throw new Error(`API error: ${response.status}`);
    const data = await response.json();

    const tempProp = data.properties.find(p => p.parameters && p.parameters.instance === "temperature");
    const batteryProp = data.properties.find(p => p.parameters && p.parameters.instance === "battery_level");

    return {
        temperature: tempProp && tempProp.state ? tempProp.state.value : null,
        lastUpdated: tempProp ? tempProp.last_updated : null,
        battery: batteryProp && batteryProp.state ? batteryProp.state.value : null,
        status: data.status || null,
    };
}

function getTempOneHourAgo(history) {
    const targetTime = new Date(Date.now() - 60 * 60 * 1000);
    let closest = null, minDiff = Infinity;
    for (const entry of history) {
        const diff = Math.abs(entry.time - targetTime);
        if (diff < minDiff) { minDiff = diff; closest = entry; }
    }
    if (closest && (Date.now() - closest.time) > 90 * 60 * 1000) return null;
    return closest ? closest.temp : null;
}

// ===== БЫСТРАЯ ПРОВЕРКА (каждую минуту): низкая и экстремально низкая =====
async function checkLowTempFast(env) {
    const state = await loadState(env);
    const TEMP_FILTER_MIN = Number(env.TEMP_FILTER_MIN ?? 30);
    const TEMP_EXTREME_MIN = Number(env.TEMP_EXTREME_MIN ?? 23);
    const LOW_TEMP_ALERT_THRESHOLD = Number(env.LOW_TEMP_ALERT_THRESHOLD ?? 10);

    try {
        const data = await fetchSensorData(env);
        if (data.status === "offline" || data.temperature === null) return;

        const currentTemp = data.temperature;

        // Экстремально низкая — сразу
        if (currentTemp < TEMP_EXTREME_MIN) {
            if (!state.extremeTempNotified) {
                await sendEmergencyAlert(env,
                    `🆘 <b>ЭКСТРЕМАЛЬНО НИЗКАЯ ТЕМПЕРАТУРА!</b>\n` +
                    `Показание: <b>${currentTemp.toFixed(1)}°C</b> (порог ${TEMP_EXTREME_MIN}°C).\n` +
                    `Проверьте датчик и котёл немедленно.`,
                    'Экстремально низкая температура'
                );
                state.extremeTempNotified = true;
                await saveState(env, state, true);
            }
            return;
        }

        // Если вернулись выше экстремального порога — сбрасываем флаг
        if (state.extremeTempNotified) {
            state.extremeTempNotified = false;
            await saveState(env, state, true);
        }

        // Обычная низкая — считаем подряд
        if (currentTemp < TEMP_FILTER_MIN) {
            state.lowTempStreak = (state.lowTempStreak || 0) + 1;
            console.log(`[Fast] Низкая: ${currentTemp}°C (подряд: ${state.lowTempStreak})`);

            if (state.lowTempStreak >= LOW_TEMP_ALERT_THRESHOLD && !state.lowTempNotified) {
                await sendEmergencyAlert(env,
                    `🌡️ <b>Температура стабильно низкая!</b>\n` +
                    `Показания ниже ${TEMP_FILTER_MIN}°C держатся уже ${state.lowTempStreak} минут подряд.\n` +
                    `Последнее значение: <b>${currentTemp.toFixed(1)}°C</b>.\n` +
                    `Возможно, датчик сняли с батареи. Проверьте.`,
                    'Низкая температура'
                );
                state.lowTempNotified = true;
                await saveState(env, state, true);
            }
        }
    } catch (e) {
        console.error("[Fast] Ошибка:", e.message);
    }
}

// ===== ПОЛНАЯ ПРОВЕРКА (каждые 5 минут) =====
async function pollSensor(env) {
    const state = await loadState(env);
    const OFFLINE_THRESHOLD_MIN = Number(env.OFFLINE_THRESHOLD_MIN ?? 20);
    const TEMP_FILTER_MIN = Number(env.TEMP_FILTER_MIN ?? 30);
    const TEMP_EXTREME_MIN = Number(env.TEMP_EXTREME_MIN ?? 23);
    const LOW_TEMP_ALERT_THRESHOLD = Number(env.LOW_TEMP_ALERT_THRESHOLD ?? 10);

    try {
        const data = await fetchSensorData(env);

        // 1. Офлайн
        if (data.status === "offline") {
            if (!state.offlineNotified) {
                await sendEmergencyAlert(env,
                    `📡 <b>Датчик недоступен!</b>\nУстройство offline. Проверьте питание и Zigbee.`,
                    'Датчик offline'
                );
                state.offlineNotified = true;
                await saveState(env, state, true);
            }
            return;
        }

        // 2. Свежесть данных
        if (data.lastUpdated) {
            const ageMin = (Date.now() / 1000 - data.lastUpdated) / 60;
            if (ageMin > OFFLINE_THRESHOLD_MIN) {
                if (!state.offlineNotified) {
                    await sendEmergencyAlert(env,
                        `📡 <b>Данные не обновляются!</b>\nПоследнее обновление: ${ageMin.toFixed(0)} мин назад.`,
                        'Нет данных с датчика'
                    );
                    state.offlineNotified = true;
                    await saveState(env, state, true);
                }
                return;
            }
        }

        // 3. Восстановление связи
        if (state.offlineNotified) {
            state.offlineNotified = false;
            await sendEmergencyAlert(env,
                `✅ <b>Связь с датчиком восстановлена.</b>`,
                'Связь восстановлена'
            );
            await saveState(env, state, true);
        }

        if (data.temperature === null) return;
        const currentTemp = data.temperature;
        const now = new Date();

        // 4. Экстремально низкая температура
        if (currentTemp < TEMP_EXTREME_MIN) {
            if (!state.extremeTempNotified) {
                await sendEmergencyAlert(env,
                    `🆘 <b>ЭКСТРЕМАЛЬНО НИЗКАЯ ТЕМПЕРАТУРА!</b>\n` +
                    `Показание: <b>${currentTemp.toFixed(1)}°C</b> (порог ${TEMP_EXTREME_MIN}°C).\n` +
                    `Проверьте датчик и котёл немедленно.`,
                    'Экстремально низкая температура'
                );
                state.extremeTempNotified = true;
                await saveState(env, state, true);
            }
            await saveState(env, state);
            return;
        }

        // Если вернулись выше экстремального порога — сбрасываем флаг
        if (state.extremeTempNotified) {
            state.extremeTempNotified = false;
            await saveState(env, state, true);
        }

        // 5. Обычная низкая температура (синхронизация с быстрой проверкой)
        if (currentTemp < TEMP_FILTER_MIN) {
            if (!state.lowTempStreak || state.lowTempStreak === 0) state.lowTempStreak = 1;
            if (state.lowTempStreak >= LOW_TEMP_ALERT_THRESHOLD && !state.lowTempNotified) {
                await sendEmergencyAlert(env,
                    `🌡️ <b>Температура стабильно низкая!</b>\n` +
                    `Показания ниже ${TEMP_FILTER_MIN}°C. Последнее: <b>${currentTemp.toFixed(1)}°C</b>.\n` +
                    `Возможно, датчик сняли с батареи.`,
                    'Низкая температура'
                );
                state.lowTempNotified = true;
            }
            await saveState(env, state);
            return;
        }

        // 6. Возврат к норме
        if (state.lowTempStreak > 0 || state.lowTempNotified) {
            if (state.lowTempNotified) {
                await sendEmergencyAlert(env,
                    `✅ <b>Температура вернулась в норму.</b> Сейчас: ${currentTemp.toFixed(1)}°C.`,
                    'Температура в норме'
                );
            }
            state.lowTempStreak = 0;
            state.lowTempNotified = false;
            await saveState(env, state, true);
        }

        console.log(`[${now.toISOString()}] Температура: ${currentTemp}°C`);

        // 7. Резкое падение
        const tempHourAgo = getTempOneHourAgo(state.history);
        const TEMP_DROP_THRESHOLD = Number(env.TEMP_DROP_THRESHOLD ?? 10);
        if (tempHourAgo !== null && (tempHourAgo - currentTemp) >= TEMP_DROP_THRESHOLD) {
            await sendEmergencyAlert(env,
                `⚠️ <b>Резкое падение температуры!</b>\n` +
                `Было (час назад): ${tempHourAgo.toFixed(1)}°C\n` +
                `Сейчас: ${currentTemp.toFixed(1)}°C\n` +
                `Падение: ${(tempHourAgo - currentTemp).toFixed(1)}°C.`,
                'Резкое падение температуры'
            );
        }

        // 8. История
        state.history.push({ time: now, temp: currentTemp });
        const MAX_HISTORY = Number(env.MAX_HISTORY ?? 30);
        if (state.history.length > MAX_HISTORY) state.history = state.history.slice(-MAX_HISTORY);

        // 9. Батарея
        const NOTIFY_BATTERY_WARN = Number(env.NOTIFY_BATTERY_WARN ?? 5);
        const NOTIFY_BATTERY_CRIT = Number(env.NOTIFY_BATTERY_CRIT ?? 2);
        if (data.battery !== null) {
            if (data.battery < NOTIFY_BATTERY_CRIT && !state.batteryCriticalSent) {
                await sendEmergencyAlert(env,
                    `🔴 <b>СРОЧНО: Батарейка датчика почти села!</b>\nУровень: ${data.battery}%. Замените немедленно.`,
                    'Батарейка села'
                );
                state.batteryCriticalSent = true;
            } else if (data.battery < NOTIFY_BATTERY_WARN && !state.batteryWarningSent) {
                await sendEmergencyAlert(env,
                    `🟡 <b>Пора менять батарейку в датчике.</b>\nУровень: ${data.battery}%.`,
                    'Пора менять батарейку'
                );
                state.batteryWarningSent = true;
            }
            if (data.battery > 10) {
                state.batteryWarningSent = false;
                state.batteryCriticalSent = false;
            }
        }

        await saveState(env, state);
    } catch (e) {
        console.error("pollSensor:", e.message);
        if (!state.offlineNotified) {
            await sendEmergencyAlert(env,
                `📡 <b>Ошибка связи с API Яндекса!</b>\n<code>${e.message}</code>`,
                'Ошибка API'
            );
            state.offlineNotified = true;
            await saveState(env, state, true);
        }
    }
}

// ===== WORKER =====
export default {
    async fetch(request, env, ctx) {
        const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

        const mainKeyboard = new InlineKeyboard()
            .text('📊 Текущая температура', 'get_temp').row()
            .text('📡 Проверить соединение', 'check_connection').row()
            .text('⚠️ Тест: Температура падает', 'test_alert_drop').row()
            .text('🆘 Тест: Резкое падение', 'test_alert_critical');

        bot.command('start', async (ctx) => {
            await ctx.reply('Выбери действие:', { reply_markup: mainKeyboard });
        });

        bot.callbackQuery('get_temp', async (ctx) => {
            await ctx.answerCallbackQuery();
            try {
                const data = await fetchSensorData(env);
                if (data.status === "offline") {
                    return ctx.reply("📡 <b>Датчик offline.</b>", { parse_mode: 'HTML' });
                }
                if (data.temperature === null) {
                    return ctx.reply("Температура отсутствует в ответе API.");
                }
                let msg = `🌡️ <b>${data.temperature.toFixed(1)}°C</b>`;
                if (data.battery !== null) msg += ` | 🔋 ${data.battery}%`;
                if (data.lastUpdated) {
                    const ageMin = (Date.now() / 1000 - data.lastUpdated) / 60;
                    msg += `\n🕐 <i>${ageMin.toFixed(0)} мин назад</i>`;
                }
                await ctx.reply(msg, { parse_mode: 'HTML', reply_markup: mainKeyboard });
            } catch (e) {
                await ctx.reply(`📡 Ошибка: <code>${e.message}</code>`, { parse_mode: 'HTML' });
            }
        });

        bot.callbackQuery('check_connection', async (ctx) => {
            await ctx.answerCallbackQuery();
            try {
                const data = await fetchSensorData(env);
                if (data.status === "offline") {
                    return ctx.reply("📡 <b>Соединение:</b> ❌ OFFLINE", { parse_mode: 'HTML' });
                }
                if (data.lastUpdated) {
                    const ageMin = (Date.now() / 1000 - data.lastUpdated) / 60;
                    if (ageMin > 20) {
                        return ctx.reply(`📡 <b>Соединение:</b> ⚠️ данные устарели (${ageMin.toFixed(0)} мин)`, { parse_mode: 'HTML' });
                    }
                    return ctx.reply(`✅ <b>Соединение в норме.</b> (${ageMin.toFixed(0)} мин назад)`, { parse_mode: 'HTML' });
                }
                await ctx.reply("✅ API отвечает.");
            } catch (e) {
                await ctx.reply(`📡 ❌ <code>${e.message}</code>`, { parse_mode: 'HTML' });
            }
        });

        bot.callbackQuery('test_alert_drop', async (ctx) => {
            await ctx.answerCallbackQuery();
            await ctx.reply(`⚠️ <b>Тест:</b> температура падает.`, { parse_mode: 'HTML' });
        });

        bot.callbackQuery('test_alert_critical', async (ctx) => {
            await ctx.answerCallbackQuery();
            await ctx.reply(`🆘 <b>Тест:</b> критическое падение.`, { parse_mode: 'HTML' });
        });

        bot.on('callback_query:data', async (ctx) => { await ctx.answerCallbackQuery(); });

        return webhookCallback(bot, "cloudflare-mod")(request);
    },

    async scheduled(controller, env, ctx) {
        if (controller.cron === "* * * * *") {
            ctx.waitUntil(checkLowTempFast(env));
            return;
        }
        if (controller.cron === "*/5 * * * *") {
            ctx.waitUntil(pollSensor(env));
        }
    }
};
