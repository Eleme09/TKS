# Conciliación oficial de Chaturbate

El sondeo obtiene **el saldo observado**, no el retiro confirmado. Una recarga más frecuente no puede recuperar movimientos ocurridos entre la última muestra y el vaciado. La pantalla **Desprendibles → Verificar turno tarde** compara todos los perfiles asignados al turno con el último cierre oficial registrado (la asignación es la actual). Un dato que no se ha confirmado queda **pendiente**; cero solo es oficial si fue confirmado como tal.

Con **Conciliar tokens de Chaturbate**, administración puede registrar el total oficial de una quincena cerrada y su referencia. Se revisa el total de TKS antes de escribir, no se admite sobrescribir un cierre y reenviar el mismo valor no duplica nada. El valor oficial sustituye al estimado tanto en el desprendible personal como en el del estudio; Stripchat conserva su cálculo. La quincena abierta sigue mostrando su estimado. No se agrega ninguna corrección por defecto ni se alteran tips, retiros ni la importación de CSV existente.

## Instalación en un entorno de pruebas

1. Aplicar `migrations/20261219_chaturbate_official_closes.sql` al Supabase de pruebas. No ejecutarla contra producción mientras se valida el flujo.
2. Verificar que el backend tenga ya configurada `SUPABASE_SERVICE_KEY`, solo del lado servidor, y activar `TKS_OFFICIAL_CLOSES_ENABLED=1`. Sin ambos, la funcionalidad queda desactivada.
3. Probar con datos de prueba una quincena cerrada: comparar todo el turno, registrar el total de una modelo, revisar los desprendibles, reintentar el mismo total y confirmar que el rol modelo no pueda invocar las rutas de conciliación. Confirmar que los roles de la Data API `anon` y `authenticated` no accedan a la tabla.
4. En producción no registrar cifras sin cotejo del reporte oficial íntegro. La Stats API documentada no entrega los retiros del estudio; la captura de saldo no reemplaza un archivo oficial. La automatización de revisión nocturna señala huecos, pero no rellena montos.
