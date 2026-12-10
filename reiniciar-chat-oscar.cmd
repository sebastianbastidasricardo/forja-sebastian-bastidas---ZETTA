@echo off
REM Reinicia el chat de Telegram de OSCAR (Oscar Bastidas).
REM Borra mensajes, citas, tickets y la conversacion SOLO de telegram:260065044.
cd /d "C:\Users\SEBASTIAN\Desktop\MI-Agente-IA\starter"
echo Reiniciando el chat de Oscar...
call npx wrangler d1 execute DB --remote --command "DELETE FROM messages WHERE conversation_id='telegram:260065044'; DELETE FROM leads WHERE conversation_id='telegram:260065044'; DELETE FROM tickets WHERE conversation_id='telegram:260065044'; DELETE FROM conversations WHERE id='telegram:260065044';"
echo.
echo Listo. El chat de Oscar quedo en cero.
pause
