@echo off
REM Reinicia TU propio chat de Telegram (Sebastian) para probar como usuario nuevo.
REM Borra mensajes, citas, tickets y la conversacion SOLO de telegram:8374579986.
cd /d "C:\Users\SEBASTIAN\Desktop\MI-Agente-IA\starter"
echo Reiniciando tu chat de Telegram (Sebastian)...
call npx wrangler d1 execute DB --remote --command "DELETE FROM messages WHERE conversation_id='telegram:8374579986'; DELETE FROM leads WHERE conversation_id='telegram:8374579986'; DELETE FROM tickets WHERE conversation_id='telegram:8374579986'; DELETE FROM conversations WHERE id='telegram:8374579986';"
echo.
echo Listo. Tu chat quedo en cero. Abre Telegram y escribele "hola" al bot.
pause
